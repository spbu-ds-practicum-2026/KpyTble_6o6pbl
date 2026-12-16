#!/usr/bin/env python3
"""Local test UI and fixed-upstream REST bridge (Python standard library only)."""
import argparse
import http.client
import json
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


class Handler(SimpleHTTPRequestHandler):
    gateway = None

    def do_GET(self):
        if self.path == "/config":
            upstream = self.gateway
            websocket = upstream._replace(scheme="wss" if upstream.scheme == "https" else "ws",
                                          path=upstream.path.rstrip("/") + "/ws").geturl()
            data = json.dumps({"websocket": websocket}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        super().do_GET()

    def log_message(self, fmt, *args):
        # Never log request bodies: entry responses contain session tokens.
        if self.command != "POST":
            super().log_message(fmt, *args)

    def do_POST(self):
        if self.path not in ("/gateway/rooms", "/gateway/rooms/join"):
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.send_error(400)
            return
        if not 0 < size <= 65536:
            self.send_error(413)
            return
        body = self.rfile.read(size)
        upstream = self.gateway
        connection_type = http.client.HTTPSConnection if upstream.scheme == "https" else http.client.HTTPConnection
        connection = connection_type(upstream.hostname, upstream.port, timeout=10)
        try:
            connection.request("POST", upstream.path.rstrip("/") + self.path.removeprefix("/gateway"),
                               body=body, headers={"Content-Type": "application/json"})
            response = connection.getresponse()
            data = response.read(65537)
            if len(data) > 65536:
                raise ValueError("oversized upstream response")
            status = response.status
        except (OSError, ValueError, http.client.HTTPException):
            status = 502
            data = json.dumps({"error": {"code": "gateway_unavailable", "message": "Не удалось обратиться к Gateway"}}).encode()
        finally:
            connection.close()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", default="http://127.0.0.1:8080")
    parser.add_argument("--port", type=int, default=8098)
    args = parser.parse_args()
    upstream = urlsplit(args.gateway)
    if upstream.scheme not in ("http", "https") or not upstream.hostname or upstream.username or upstream.password or upstream.query or upstream.fragment:
        parser.error("--gateway должен быть HTTP(S)-адресом без пароля, query и fragment")
    Handler.gateway = upstream
    root = Path(__file__).resolve().parent / "web"
    server = ThreadingHTTPServer(("127.0.0.1", args.port), partial(Handler, directory=str(root)))
    print(f"Тестовый стенд: http://127.0.0.1:{server.server_port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
