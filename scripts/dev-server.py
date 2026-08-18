#!/usr/bin/env python3
"""Static files for the demo, served so the browser never keeps a stale copy.

`python3 -m http.server` sends `Last-Modified` and no `Cache-Control`, which
lets a browser cache heuristically. For an ES module that means an ordinary
refresh can keep running the previous copy — which showed up as a protocol
mismatch against an engine that had already moved on, and looked like the
client had not been changed at all.

Development only. Nothing here is meant to face a network.
"""
from __future__ import annotations

import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5174


class NoCacheHandler(SimpleHTTPRequestHandler):
    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Expires", "0")
        super().end_headers()


if __name__ == "__main__":
    handler = partial(NoCacheHandler, directory=".")
    print(f"serving the demo on http://127.0.0.1:{PORT}/demo/ (nothing cached)")
    ThreadingHTTPServer(("127.0.0.1", PORT), handler).serve_forever()
