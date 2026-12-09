#!/usr/bin/env python3
"""Serve the Habla web app for development.

    python3 web/serve.py [port]          # default 8792 → http://localhost:8792

Files come from this folder (its assets/ and stage/ entries are links into HablaApp/Habla/Resources).
POST /v1/* is forwarded to the Habla cloud service (HABLA_CLOUD, default the deployed habla-api), so
the page talks to its own origin exactly as it does when the service itself serves it.
"""
import os
import posixpath
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent
CLOUD = os.environ.get("HABLA_CLOUD", "https://habla-api-ywksh7f54q-uc.a.run.app").rstrip("/")
TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".m4a": "audio/mp4",
    ".wav": "audio/wav", ".ttf": "font/ttf", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm",
}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _bytes(self, code, data, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def do_GET(self):
        rel = posixpath.normpath(unquote(self.path.split("?")[0].split("#")[0])).lstrip("/")
        if rel in ("", "."):
            rel = "index.html"
        path = ROOT / rel
        if rel.startswith("..") or not path.is_file():
            return self._bytes(404, b"not found", "text/plain")
        self._bytes(200, path.read_bytes(), TYPES.get(path.suffix.lower(), "application/octet-stream"))

    do_HEAD = do_GET

    def do_POST(self):
        if not self.path.startswith("/v1/"):
            return self._bytes(404, b'{"error": "not found"}', "application/json")
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        req = urllib.request.Request(CLOUD + self.path, data=body, method="POST")
        for h in ("Content-Type", "Authorization"):
            if self.headers.get(h):
                req.add_header(h, self.headers[h])
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return self._bytes(r.status, r.read(), r.headers.get("Content-Type", "application/json"))
        except urllib.error.HTTPError as e:
            return self._bytes(e.code, e.read(), e.headers.get("Content-Type", "application/json"))
        except Exception as e:
            return self._bytes(502, ('{"error": "could not reach the cloud service: %s"}' % str(e).replace('"', "'")).encode(), "application/json")

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT") or (sys.argv[1] if len(sys.argv) > 1 else 8792))
    print(f"Habla web on http://localhost:{port}  (cloud calls go to {CLOUD})", flush=True)
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
