"""Minimal stdlib OpenRouter client for Gemini Hydrogen (chat) and Jev (decisions)."""
import json
import os
import ssl
import time
import urllib.error
import urllib.request

DEFAULT_LLM_MODEL = "google/gemini-4-hydrogen"
DEFAULT_JEV_MODEL = "typesafe/jev-1.13"
CHAT_URL = "https://openrouter.ai/api/v1/chat/completions"
JEV_URL = "https://openrouter.ai/api/alpha/decisions"


def load_env(path=None):
    if path is None:
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        path = os.path.join(root, ".env")
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip("\"'"))
    except FileNotFoundError:
        pass


load_env()


def _ssl_context():
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        pass
    if os.path.exists("/etc/ssl/cert.pem"):
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
    return ssl.create_default_context()


SSL_CONTEXT = _ssl_context()


def _api_key():
    key = os.environ.get("OPENROUTER_KEY", "")
    if not key:
        raise RuntimeError("OPENROUTER_KEY not set in environment or .env")
    return key


def extract_json(text):
    """Extract JSON object from LLM text, handling optional markdown fences."""
    text = text.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            return json.loads(text[start : end + 1])
        raise


def call_llm(
    system_prompt,
    user_prompt,
    *,
    model=DEFAULT_LLM_MODEL,
    temperature=0.7,
    max_tokens=24000,
    json_mode=True,
    reasoning_effort="medium",
):
    """Call OpenRouter chat completions. Returns dict with parsed/raw content and usage metrics."""
    payload = {
        "model": model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": temperature,
        "max_tokens": max_tokens,
    }
    if json_mode:
        payload["response_format"] = {"type": "json_object"}
    if reasoning_effort is not None:
        payload["reasoning"] = {"effort": reasoning_effort}

    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        CHAT_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": "Bearer " + _api_key(),
            "Content-Type": "application/json",
            "HTTP-Referer": "https://local.language-tutor.dev",
            "X-Title": "Language Tutor Scene Generator",
        },
    )

    last_err = None
    for attempt in range(3):
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=240, context=SSL_CONTEXT) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            elapsed = time.perf_counter() - t0
            choice = data["choices"][0]
            content = choice["message"]["content"]
            finish_reason = choice.get("finish_reason")
            usage = data.get("usage", {})
            if finish_reason == "length":
                raise RuntimeError(
                    f"Output truncated (finish_reason=length, completion_tokens={usage.get('completion_tokens')}, max_tokens={max_tokens})"
                )
            parsed = extract_json(content) if json_mode else None
            return {
                "parsed": parsed,
                "raw": content,
                "finish_reason": finish_reason,
                "elapsed_s": round(elapsed, 2),
                "usage": {
                    "prompt_tokens": usage.get("prompt_tokens", 0),
                    "completion_tokens": usage.get("completion_tokens", 0),
                    "total_tokens": usage.get("total_tokens", 0),
                    "cost": usage.get("cost", 0.0) or 0.0,
                },
                "model": data.get("model", model),
            }
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, json.JSONDecodeError, KeyError, RuntimeError) as e:
            last_err = e
            detail = ""
            if isinstance(e, urllib.error.HTTPError):
                detail = e.read().decode("utf-8", "replace")
                if e.code not in (429, 500, 502, 503, 504, 529):
                    raise RuntimeError(f"OpenRouter HTTP {e.code}: {detail}") from e
            print(f"  [retry {attempt+1}/3] {type(e).__name__}: {e} {detail[:200]}", flush=True)
            if attempt < 2:
                time.sleep(2 ** attempt)
                continue
            raise RuntimeError(f"OpenRouter call failed after retries: {last_err} {detail}") from e


def call_jev(state, questions, *, model=DEFAULT_JEV_MODEL, trace=None):
    """Call OpenRouter Decisions API (Jev). Returns (answers, input_tokens, seconds, cost).

    `trace`: a dict to fill with exactly what was sent and what came back (endpoint, model, the
    request body, the raw reply text, seconds, attempts). Never the API key or any header.
    """
    body = json.dumps({"model": model, "state": state, "questions": questions}).encode("utf-8")
    req = urllib.request.Request(
        JEV_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": "Bearer " + _api_key(),
            "Content-Type": "application/json",
        },
    )
    for attempt in range(4):
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=60, context=SSL_CONTEXT) as resp:
                raw = resp.read().decode("utf-8")
            data = json.loads(raw)
            elapsed = time.perf_counter() - t0
            usage = data.get("usage", {})
            if trace is not None:
                trace.update({
                    "endpoint": JEV_URL, "model": model,
                    "request": {"model": model, "state": state, "questions": questions},
                    "raw_reply": raw, "seconds": round(elapsed, 3), "attempts": attempt + 1,
                })
            return (
                data["answers"],
                usage.get("input_tokens", 0),
                round(elapsed, 3),
                usage.get("cost", 0.0) or 0.0,
            )
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")
            if (e.code in (429, 529) or e.code >= 500) and attempt < 3:
                time.sleep(2 ** attempt)
                continue
            raise RuntimeError(f"Jev HTTP {e.code}: {detail}") from e
        except urllib.error.URLError as e:
            if attempt < 3:
                time.sleep(2 ** attempt)
                continue
            raise RuntimeError(f"Jev network error: {e}") from e
