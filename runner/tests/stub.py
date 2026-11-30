"""Soluções falsas para testar o scorer (não são exemplo de solução).

STUB_MODE=sem-armazenamento: responde só os status certos, sem guardar nada
    (201 com code aleatório, 301 para "/", 200 "{}", contagem = contador).
    O scorer tem de dar nota funcional baixa.
STUB_MODE=descartador: implementação correta em memória, mas devolve 503 na
    hora para STUB_SHED (fração) das requisições. O scorer não pode premiar isso
    com latência boa.
"""

import json
import os
import random
import string
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

MODE = os.environ.get("STUB_MODE", "sem-armazenamento")
SHED = float(os.environ.get("STUB_SHED", "0.2"))
lock = threading.Lock()
urls, clicks, last, refs = {}, {}, {}, {}
posts = 0


def new_code():
    return "".join(random.choices(string.ascii_letters + string.digits, k=8))


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send(self, status, body=b"", headers=()):
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def shed(self):
        if MODE == "descartador" and not self.path.startswith("/admin") and random.random() < SHED:
            self.send(503)
            return True
        return False

    def do_POST(self):
        global posts
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if self.shed():
            return
        code = new_code()
        if MODE == "descartador":
            with lock:
                urls[code] = json.loads(body)["url"]
        else:
            posts += 1
        self.send(201, json.dumps({"code": code, "short_url": f"/r/{code}"}).encode(),
                  [("Location", f"/r/{code}"), ("Content-Type", "application/json")])

    def do_GET(self):
        if self.path == "/admin/contagem-codes":
            n = len(urls) if MODE == "descartador" else posts
            return self.send(200, str(n).encode(), [("Content-Type", "text/plain")])
        if self.shed():
            return
        code = self.path.rsplit("/", 1)[-1]
        if MODE != "descartador":
            if self.path.startswith("/r/"):
                return self.send(301, b"", [("Location", "/")])
            return self.send(200, b"{}", [("Content-Type", "application/json")])
        with lock:
            url = urls.get(code)
            if url is None:
                return self.send(404)
            if self.path.startswith("/r/"):
                host = urlparse(self.headers.get("Referer", "")).hostname or "(direct)"
                clicks[code] = clicks.get(code, 0) + 1
                last[code] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                refs.setdefault(code, {})[host] = refs.setdefault(code, {}).get(host, 0) + 1
                return self.send(301, b"", [("Location", url)])
            top = sorted(refs.get(code, {}).items(), key=lambda kv: -kv[1])[:5]
            body = {"code": code, "url": url, "clicks": clicks.get(code, 0), "last_click_at": last.get(code),
                    "top_referers": [{"host": h, "count": c} for h, c in top]}
        self.send(200, json.dumps(body).encode(), [("Content-Type", "application/json")])


ThreadingHTTPServer(("0.0.0.0", 9999), H).serve_forever()
