import http.client
import importlib.util
import json
import threading
import unittest
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("test_site_server", ROOT / "server.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        data = json.dumps({"path": self.path, "display_name": body["display_name"]}).encode()
        self.send_response(201)
        self.end_headers()
        self.wfile.write(data)


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        module.Handler.gateway = urlsplit(f"http://127.0.0.1:{self.upstream.server_port}")
        self.site = ThreadingHTTPServer(("127.0.0.1", 0), partial(module.Handler, directory=str(ROOT / "web")))
        for server in (self.upstream, self.site):
            threading.Thread(target=server.serve_forever, daemon=True).start()

    def tearDown(self):
        for server in (self.site, self.upstream):
            server.shutdown()
            server.server_close()

    def request(self, method, path, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.site.server_port)
        try:
            connection.request(method, path, body)
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    def test_static_page(self):
        status, body = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"2.5.1", body)

    def test_websocket_config_matches_rest_upstream(self):
        status, body = self.request("GET", "/config")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["websocket"], f"ws://127.0.0.1:{self.upstream.server_port}/ws")

    def test_entry_bridge(self):
        for path in ("/rooms", "/rooms/join"):
            status, body = self.request("POST", "/gateway" + path, json.dumps({"display_name": "Test"}))
            self.assertEqual(status, 201)
            self.assertEqual(json.loads(body)["path"], path)

    def test_no_arbitrary_proxy_routes(self):
        self.assertEqual(self.request("POST", "/gateway/internal/rooms/x/membership", "{}")[0], 404)

    def test_body_limit(self):
        self.assertEqual(self.request("POST", "/gateway/rooms", "x" * 65537)[0], 413)


if __name__ == "__main__":
    unittest.main()
