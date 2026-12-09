#!/usr/bin/env python3
"""Habla cloud service (Cloud Run): only the calls that need the OpenRouter key.

Speech recognition, scheduling (FSRS) and the learner's progress live on the phone. This service
grades a drill answer with the Jev judge and routes conversation turns, and nothing else. It keeps
no state: a live conversation travels as a signed, compressed token in the `session` field, so
any instance (or a fresh one after a restart) can continue it.

    POST /v1/grade            {"scene","item","variant_id"?,"transcript","debug"?}
    POST /v1/roleplay/start   {"scene","mode","comp_mastery","pacing"?,"mission"?,
                               "micro_exchange"?|"micro_exchange_id"?,"initial_blackboard"?}
    POST /v1/roleplay/step    {"session","transcript","rung"}
    GET  /v1/health
    GET  /                    the web app (../web), served from here so its /v1 calls stay on one origin

Every /v1 call needs `Authorization: Bearer $HABLA_APP_KEY`. With HABLA_WEB_OPEN=1 the web app served from
here may also call without a key (a browser request whose Origin is this service's own host), so a
plain link is enough to try it; anyone who has the link can then use the service.
Contract: HablaApp/Habla/Local/Contracts.swift.
"""
from __future__ import annotations

import base64
import gzip
import hashlib
import hmac
import json
import os
import posixpath
import random
import re
import sys
import threading
import time
import zlib
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

HERE = os.path.dirname(os.path.abspath(__file__))
# In the image the app modules sit next to this file; in the repo they are in ../app and ../scene_gen
for p in (HERE, os.path.join(HERE, "app"), os.path.join(HERE, "..", "app"), os.path.join(HERE, "..", "scene_gen")):
    if os.path.isdir(p):
        sys.path.insert(0, p)

# The shared modules keep a SQLite store for the local web app; here it only backs the grade cache.
os.environ.setdefault("HABLA_DB", "/tmp/habla-cloud.db")
import storage  # noqa: E402

storage.STORE = storage.Store(os.environ["HABLA_DB"])
import server as core  # noqa: E402  (scenes, grading, TutorSession; no models are loaded)

core.STORE = storage.STORE

APP_KEY = os.environ.get("HABLA_APP_KEY", "")
SESSION_SECRET = (os.environ.get("HABLA_SESSION_SECRET") or APP_KEY or "dev").encode()
# The page this service serves may call /v1 without the app key (see the note at the top)
WEB_OPEN = os.environ.get("HABLA_WEB_OPEN", "") == "1"
SESSION_TTL_S = 6 * 3600
PORT = int(os.environ.get("PORT", "8080"))
# In the image: /srv/app/static/asr-test.html (staged by deploy.sh); in the repo: ../app/static/
ASR_TEST_PAGE = next(
    (p for p in (os.path.join(HERE, "app", "static", "asr-test.html"),
                 os.path.join(HERE, "..", "app", "static", "asr-test.html")) if os.path.isfile(p)),
    os.path.join(HERE, "app", "static", "asr-test.html"),
)
# The page's example audio: the café lines' bundled Gemini TTS takes, <sha1>.m4a. In the image
# deploy.sh stages the ones the page names; in the repo they are the iOS app's voice bank.
ASR_VOICE_DIR = next(
    (p for p in (os.path.join(HERE, "app", "static", "asr-voice"),
                 os.path.join(HERE, "..", "HablaApp", "Habla", "Resources", "Voice")) if os.path.isdir(p)),
    os.path.join(HERE, "app", "static", "asr-voice"),
)
ASR_VOICE_RE = re.compile(r"^/asr-test/voice/([0-9a-f]{40}\.m4a)$")
# The web app. In the image: /srv/web (deploy.sh copies ../web with its linked assets); in the repo: ../web
WEB_DIR = next((p for p in (os.path.join(HERE, "web"), os.path.join(HERE, "..", "web")) if os.path.isdir(p)), "")
WEB_TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8", ".m4a": "audio/mp4", ".wav": "audio/wav", ".ttf": "font/ttf",
    ".svg": "image/svg+xml", ".png": "image/png",
}
# Code and content are revalidated on every visit (a deploy shows at once); recordings and fonts are kept a day.
WEB_KEPT = {".m4a", ".wav", ".ttf", ".png"}
WEB_TEXT = {".html", ".js", ".css", ".json", ".svg"}
_WEB_GZIP: dict[str, tuple[str, bytes]] = {}


# ---------------------------------------------------------------- grading

_GRADE_LOCK = threading.Lock()
_GRADES: OrderedDict[str, dict[str, Any]] = OrderedDict()


def grade(body: dict[str, Any]) -> dict[str, Any]:
    scene = core.SCENES[body["scene"]]
    item = body["item"]
    if item not in scene.items:
        raise KeyError(item)
    g = core.grade_drill(
        scene, item, body.get("transcript", "") or "", variant_id=body.get("variant_id"), commit_srs=False,
        used_replay=bool(body.get("used_replay", False)), hinted=int(body.get("hinted") or 0),
        # Opt-in (session replay): adds "judge_debug" (the exact judge request and its raw reply)
        debug=bool(body.get("debug", False)),
    )
    g.pop("fsrs_updates", None)
    return g


# ---------------------------------------------------------------- conversations

# Attributes of a TutorSession that change during a conversation; everything else is rebuilt
# from the scene content.
_STATE = (
    "blackboard", "history", "last_npc_beat_id", "last_npc_text", "fired_npc_beats", "finished",
    "total_jev_cost", "total_jev_tokens", "jev_latencies", "last_npc_chunks", "last_npc_codes",
    "routed_beats", "goals",
)


def _pack(sess: core.TutorSession) -> str:
    state = {k: getattr(sess, k) for k in _STATE}
    state.update({
        "scene": sess.scene_obj.key, "mode": sess.mode, "mastery": sess.mastery, "pacing": sess.pacing,
        "oos": sess.trigger_out_of_stock, "seed": sess._seed, "ts": int(time.time()),
    })
    if getattr(sess, "mission", None):
        state["mission"] = sess.mission
    if getattr(sess, "initial_blackboard", None):
        state["initial_blackboard"] = sess.initial_blackboard
    raw = zlib.compress(json.dumps(state, ensure_ascii=False, separators=(",", ":")).encode(), 9)
    blob = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    sig = hmac.new(SESSION_SECRET, blob.encode(), hashlib.sha256).hexdigest()[:32]
    return f"{blob}.{sig}"


class Expired(Exception):
    pass


def _unpack(token: str) -> core.TutorSession:
    try:
        blob, sig = token.rsplit(".", 1)
    except ValueError:
        raise Expired("This conversation is not valid. Start it again.")
    good = hmac.new(SESSION_SECRET, blob.encode(), hashlib.sha256).hexdigest()[:32]
    if not hmac.compare_digest(sig, good):
        raise Expired("This conversation is not valid. Start it again.")
    state = json.loads(zlib.decompress(base64.urlsafe_b64decode(blob + "=" * (-len(blob) % 4))))
    if time.time() - state.get("ts", 0) > SESSION_TTL_S:
        raise Expired("This conversation expired. Start it again.")
    scene = core.SCENES[state["scene"]]
    sess = core.TutorSession.__new__(core.TutorSession)
    sess.scene_obj = scene
    sess.mode = state["mode"]
    sess.mastery = state["mastery"]
    sess.pacing = state.get("pacing")
    sess.mission = state.get("mission")
    sess.initial_blackboard = state.get("initial_blackboard") or {}
    sess.picked_utts = []
    core.RoleplaySession.__init__(sess, scene.raw, trigger_out_of_stock=state["oos"], seed=None)
    sess.goals = []  # a conversation started before goals were planned keeps the old ending
    for k in _STATE:
        if k in state:
            setattr(sess, k, state[k])
    sess._seed = state["seed"]
    # A fresh, reproducible random stream for each turn
    sess.rng = random.Random(f"{sess._seed}:{len(sess.history)}")
    return sess


def _steering(sess: core.TutorSession) -> dict[str, Any]:
    ctx = sess.steering_context()
    ctx["homophone_pairs"] = [list(p) for p in ctx.get("homophone_pairs") or []]
    return ctx


def roleplay_start(body: dict[str, Any]) -> dict[str, Any]:
    scene = core.SCENES[body["scene"]]
    mode = body.get("mode", "full")
    mastery = {k: int(v) for k, v in (body.get("comp_mastery") or {}).items()}
    # "pacing" (optional): per-chunk costs for this learner and the budgets a line should fit.
    # With it the cloud no longer needs the mastery scores, so they are not carried in the token.
    pacing = body.get("pacing") if isinstance(body.get("pacing"), dict) else None
    # "mission" (optional): a mission id or card that shapes this conversation (complication, focus).
    # "micro_exchange"/"micro_exchange_id" (optional): a short slice entered mid-scene, and
    # "initial_blackboard" (optional): slots already settled before the character's first line.
    mx = body.get("micro_exchange") or body.get("micro_exchange_id")
    ibb = body.get("initial_blackboard") if isinstance(body.get("initial_blackboard"), dict) else None
    sess = core.TutorSession(
        scene, mode, {} if pacing else mastery, pacing, mission=body.get("mission"),
        initial_blackboard=ibb, micro_exchange=mx,
    )
    sess._seed = random.getrandbits(48)
    sess.rng = random.Random(f"{sess._seed}:0")
    opening = sess.start()
    npc = sess.npc_payload(opening)
    extra: dict[str, Any] = {}
    if sess.mission:
        extra["mission"] = sess.mission
        if sess.mission.get("micro_exchange_id"):
            extra["micro_exchange"] = sess.mission
        if sess.mission.get("state_card"):
            extra["state_card"] = sess.mission["state_card"]
    return {
        **extra,
        "session": _pack(sess),
        "mode": mode,
        "npc": npc,
        "suggestions": sess.suggestions(),
        "goal_checks": sess.goal_checks(),
        "active_expected_count": len(sess.steering_context()["expected"]),
        "finished": False,
        "steering": _steering(sess),
    }


def roleplay_step(body: dict[str, Any]) -> dict[str, Any]:
    """`server.roleplay_step` without the progress updates: those are returned as `credit`."""
    sess = _unpack(body["session"])
    transcript = body.get("transcript", "") or ""
    rung = int(body.get("rung", 0))
    scene = sess.scene_obj
    prev_npc_chunks = list(sess.last_npc_chunks)
    prev_npc_codes = list(sess.last_npc_codes)
    prev_suggestions = sess.suggestions()
    credit = {
        "routed": False, "picked": "", "scene": scene.key, "mode": sess.mode,
        "learner_chunks": [], "learner_codes": [],
        "prev_npc_chunks": prev_npc_chunks, "prev_npc_codes": prev_npc_codes,
        "prev_tip_chunks": list((prev_suggestions[0].get("chunk_ids") or []) if prev_suggestions else []),
        "finished": False, "testout_chunks": [], "testout_codes": [],
    }

    if not core.norm(transcript):
        return {
            "status": "NO_SPEECH",
            "session": _pack(sess),
            "npc": {**core.FALLBACK_LINE, "beat_id": "fallback", "chunk_ids": [], "meaning_codes": []},
            "fallback": True, "finished": False, "suggestions": prev_suggestions,
            "goal_checks": sess.goal_checks(), "learner_chunks": [], "debug": {},
            "steering": _steering(sess), "credit": {**credit, "no_speech": True},
        }

    sess.picked_utts = []
    rec = sess.step(transcript)
    routed = rec["status"] == "ROUTED"
    reply = rec["npc_reply"]
    finished = sess.finished
    if reply and sess.mode in ("mini", "testout") and routed and sess.mini_goal_reached(reply["beat_id"]):
        finished, reply = True, None
    if routed and not finished and sess.goals_met():
        # Everything the conversation asked for is settled: it ends here, on the character's
        # reply if that is a closing line and not another question
        finished = True
        if reply and not sess.is_closing(reply["beat_id"]):
            reply = None
    fallback = not finished and reply is None
    npc = None
    if reply:
        npc = sess.npc_payload(reply)
    elif fallback:
        npc = {**core.FALLBACK_LINE, "beat_id": "fallback", "chunk_ids": [], "meaning_codes": []}

    learner_chunks = scene.match_chunks(transcript, allow_fuzzy=True) if routed else []
    if routed:
        sess.routed_beats.append(rec["picked"])
    credit.update({
        "routed": routed, "picked": rec["picked"] or "",
        "learner_chunks": learner_chunks, "learner_codes": scene.codes_for(learner_chunks),
        "finished": finished,
    })
    if finished and sess.mode == "testout" and len(sess.routed_beats) >= 2:
        t1 = list({
            cid for it in scene.curriculum_items
            if it["kind"] == "prod" and it.get("tier") == 1 for cid in it.get("chunk_ids", [])
        })
        credit["testout_chunks"] = t1
        credit["testout_codes"] = scene.codes_for(t1)
    if finished:
        sess.finished = True

    return {
        "status": rec["status"],
        "session": _pack(sess),
        "npc": npc,
        "fallback": fallback,
        "finished": finished,
        "suggestions": [] if finished else sess.suggestions(),
        "goal_checks": sess.goal_checks(),
        "learner_chunks": learner_chunks,
        "steering": _steering(sess),
        "credit": credit,
        "debug": {
            "picked": rec["picked"], "confidence": rec["confidence"], "bundles": rec["triggered_bundles"],
            "sides": rec["triggered_sides"], "flags": rec["flags"], "effects": rec["effects_applied"],
            "ms": round(rec["latency_s"] * 1000), "cost": rec["cost_usd"], "session_cost": sess.total_jev_cost,
        },
    }


# ---------------------------------------------------------------- HTTP

ROUTES = {"/v1/grade": grade, "/v1/roleplay/start": roleplay_start, "/v1/roleplay/step": roleplay_step}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s\n" % (fmt % args))

    def _send(self, code: int, body: Any) -> None:
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _web(self, url_path: str) -> bool:
        """Answer a GET with a file of the web app. False when there is no such file."""
        rel = posixpath.normpath(url_path).lstrip("/")
        if rel in ("", "."):
            rel = "index.html"
        path = os.path.join(WEB_DIR, *rel.split("/"))
        if not WEB_DIR or rel.startswith("..") or not os.path.isfile(path):
            return False
        ext = os.path.splitext(path)[1].lower()
        st = os.stat(path)
        etag = f'"{int(st.st_mtime)}-{st.st_size}"'
        cache = "public, max-age=86400" if ext in WEB_KEPT else "no-cache"
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return True
        with open(path, "rb") as f:
            data = f.read()
        zipped = ext in WEB_TEXT and "gzip" in self.headers.get("Accept-Encoding", "")
        if zipped:
            hit = _WEB_GZIP.get(path)
            if not hit or hit[0] != etag:
                hit = _WEB_GZIP[path] = (etag, gzip.compress(data, 6))
            data = hit[1]
        self.send_response(200)
        self.send_header("Content-Type", WEB_TYPES.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        if zipped:
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Vary", "Accept-Encoding")
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(data)
        return True

    def do_GET(self):
        if self.path.split("?")[0] in ("/asr-test", "/asr-test.html"):
            # Static test page: speech recognition running in the phone's browser. No key needed; the page
            # holds nothing secret and fetches the model from Hugging Face, not from here.
            with open(ASR_TEST_PAGE, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)
            return
        m = ASR_VOICE_RE.match(self.path.split("?")[0])
        if m:
            try:
                with open(os.path.join(ASR_VOICE_DIR, m.group(1)), "rb") as f:
                    data = f.read()
            except OSError:
                return self._send(404, {"error": "not found"})
            self.send_response(200)
            self.send_header("Content-Type", "audio/mp4")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Accept-Ranges", "none")
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
            self.end_headers()
            self.wfile.write(data)
            return
        if self.path == "/v1/health":
            return self._send(200, {"ok": True, "scenes": sorted(core.SCENES), "judge_model": core.oc.DEFAULT_JEV_MODEL})
        if self._web(self.path.split("?")[0]):
            return
        return self._send(404, {"error": "not found"})

    def _own_page(self) -> bool:
        """The request comes from a page this service served: its Origin is this request's own host."""
        origin = self.headers.get("Origin", "")
        host = self.headers.get("Host", "")
        if not host or not origin.startswith(("https://", "http://")):
            return False
        if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
            return False
        return origin.split("://", 1)[1].lower() == host.lower()

    def do_POST(self):
        route = ROUTES.get(self.path.split("?")[0])
        if route is None:
            return self._send(404, {"error": "not found"})
        auth = self.headers.get("Authorization", "")
        keyed = bool(APP_KEY) and hmac.compare_digest(auth, f"Bearer {APP_KEY}")
        if not keyed and not (WEB_OPEN and self._own_page()):
            return self._send(401, {"error": "not authorised"})
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length > 1_000_000:
                return self._send(413, {"error": "request too large"})
            body = json.loads(self.rfile.read(length) or b"{}")
            return self._send(200, route(body))
        except Expired as e:
            return self._send(410, {"error": str(e)})
        except KeyError as e:
            return self._send(400, {"error": f"missing or unknown: {e}"})
        except Exception as e:
            import traceback

            traceback.print_exc(file=sys.stderr)
            return self._send(502, {"error": str(e)})


if __name__ == "__main__":
    core.oc._api_key()  # fail fast without OPENROUTER_KEY
    print(f"Habla cloud on :{PORT} (judge {core.oc.DEFAULT_JEV_MODEL}, scenes {sorted(core.SCENES)})", flush=True)
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
