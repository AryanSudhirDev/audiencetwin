#!/usr/bin/env python3
"""Dev static server with caching disabled (ES modules otherwise stick in
Chrome's memory cache across reloads). Serves the directory this file lives in.
Usage: python3 serve.py [port]"""
import functools
import http.server
import os
import sys


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8123
    here = os.path.dirname(os.path.abspath(__file__))
    handler = functools.partial(NoCacheHandler, directory=here)
    http.server.ThreadingHTTPServer(("", port), handler).serve_forever()
