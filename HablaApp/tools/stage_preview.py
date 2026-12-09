#!/usr/bin/env python3
"""Serve the app's character stage to a browser, the way the app's web view is served it.

    python3 HablaApp/tools/stage_preview.py [port] [resources]      # default 8791, Habla/Resources

    http://localhost:8791/stage-sculpt.html?light=raised                       one character
    http://localhost:8791/stage-sculpt.html?light=raised&duo=marta,carmen      two in one scene
    …&dv=look:.3,eyes:0 tries other two-shot values (the DUO table in build_stage.py)
    …&demo=1 has the two take turns talking; &t=2&state=listen freezes a still; &char=julio picks who.

Files come from Habla/Resources/Stage and Habla/Resources/Fonts; a `.js` request is answered from the
bundled `.jsres` (see Stage.swift).
"""
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RES = Path(sys.argv[2]) if len(sys.argv) > 2 else Path(__file__).resolve().parents[1] / "Habla" / "Resources"
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".ttf": "font/ttf"}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        name = Path(self.path.split("?")[0]).name or "stage-sculpt.html"
        on_disk = name[:-3] + ".jsres" if name.endswith(".js") else name
        found = next((d / on_disk for d in (RES / "Stage", RES / "Fonts") if (d / on_disk).is_file()), None)
        if not found:
            self.send_error(404)
            return
        data = found.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", TYPES.get(Path(name).suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


port = int(os.environ.get("PORT") or (sys.argv[1] if len(sys.argv) > 1 else 8791))
print(f"stage preview on http://localhost:{port}/stage-sculpt.html?light=raised&duo=marta,carmen&demo=1", flush=True)
ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
