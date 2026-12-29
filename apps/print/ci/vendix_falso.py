"""Vendix de mentira para GitHub Actions: el contrato v1 con las reglas de entrega del
servidor (reclamar, empezar, resultado) y averías a pedido. Solo biblioteca estándar.

Rechaza cualquier campo que no esté en `contrato-v1.json`, como hace el servidor.
"""

import http.server
import json
import pathlib
import queue
import threading
import uuid

CONTRACT = json.loads((pathlib.Path(__file__).parent.parent / "contrato-v1.json").read_text("utf-8"))
ASKED = CONTRACT["peticiones"]
CODE = "ABCD2345"
TOKEN = CONTRACT["respuestas"]["pair"]["token"]
STORE = CONTRACT["respuestas"]["pair"]["store_name"]


def fields(example):
    """Nombres permitidos en una petición, mirando todos sus ejemplos."""
    examples = example if isinstance(example, list) else [example]
    return set().union(*(e.keys() for e in examples))


class Vendix:
    def __init__(self, port):
        self.lock = threading.RLock()
        self.jobs = {}
        self.printers = []
        self.streams = set()
        self.problems = []  # incumplimientos del contrato
        self.linked = False
        self.down = False  # sin internet
        self.lose = set()  # finales de ruta cuya próxima respuesta se pierde
        self.after_start = None  # qué hacer apenas da permiso de imprimir
        self.beats = 0
        handler = type("Handler", (Handler,), {"v": self})
        self.http = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
        # Las pruebas cortan conexiones a propósito: no es un error que mostrar.
        self.http.handle_error = lambda *_: None
        self.http.daemon_threads = True
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    # ---------------------------------------------------- lo que hace la tienda

    def send(self, html, printer, title="Comanda", copies=1, paper=80, dpi=None, page=None):
        with self.lock:
            job = {"id": len(self.jobs) + 1, "status": "pending", "claim": None, "started": False, "error": None}
            job.update(html=html, printer=printer, title=title, copies=copies, paper=paper, dpi=dpi, page=page, claims=0)
            self.jobs[job["id"]] = job
        self.signal("jobs")
        return job

    def retry(self, job):
        with self.lock:
            job.update(status="pending", claim=None, started=False, error=None)
        self.signal("jobs")

    def signal(self, kind):
        for s in list(self.streams):
            s.put(kind)

    def cut_internet(self):
        self.down = True
        self.signal(None)

    def restore_internet(self):
        self.down = False

    def revoke(self):
        self.linked = False
        self.signal("revoked")

    # --------------------------------------------------------- lo que ve la app

    def answer(self, method, path, body, token):
        def check(name):
            extra = set(body) - fields(ASKED[name])
            if extra:
                self.problems.append(f"{path}: campos de más {extra}")

        if path == "/pair":
            check("pair")
            if body["code"].replace("-", "").upper() != CODE:
                return 400, {"error_code": "VENDIX_PRINT_CODE_INVALID_001", "message": "El código no es válido."}
            self.linked = True
            return 200, CONTRACT["respuestas"]["pair"]
        if not self.linked or token != f"Bearer {TOKEN}":
            return 401, {"error_code": "VENDIX_PRINT_AGENT_UNAUTHORIZED_001", "message": "No está vinculado."}
        if path == "/heartbeat":
            check("heartbeat")
            self.beats += 1
            return 200, {"heartbeat_seconds": 10}
        if path == "/printers":
            if method == "PUT":
                check("printers")
                extra = set().union(*(p.keys() for p in body["printers"])) - fields(ASKED["printers"]["printers"])
                if extra:
                    self.problems.append(f"impresoras: campos de más {extra}")
                self.printers = body["printers"]
            return 200, [
                {"printer_key": p["key"], "name": p["name"], "paper_width_mm": p["paper_width_mm"], "is_active": True}
                for p in self.printers
            ]
        if path == "/jobs/claim":
            check("claim")
            out = []
            for job in [j for j in self.jobs.values() if j["status"] == "pending"][: body["limit"]]:
                job.update(status="sent", claim=str(uuid.uuid4()), claims=job["claims"] + 1)
                out.append(
                    {
                        "id": job["id"],
                        "claim_id": job["claim"],
                        "printer_key": job["printer"],
                        "paper_width_mm": job["paper"],
                        "copies": job["copies"],
                        "dpi": job["dpi"],
                        "title": job["title"],
                        "html": job["html"],
                        "layout": {"is_roll": job["page"] is None},
                        "page": job["page"],
                        "campo_nuevo": "de un servidor más nuevo",
                    }
                )
            return 200, out
        job = self.jobs[int(path.split("/")[2])]
        mine = job["claim"] == body["claim_id"]
        if path.endswith("/start"):
            check("start")
            can = mine and job["status"] == "sent"
            job["started"] |= can
            if can and self.after_start:
                self.after_start()
                self.after_start = None
            return 200, {"can_print": can}
        check("result")
        accepted = mine and job["status"] in ("sent", "needs_review")
        if accepted:
            if body["result"] == "printed" and not job["started"]:
                self.problems.append(f"trabajo {job['id']}: se imprimió sin permiso")
            job["error"] = body.get("error_message")
            job["status"] = {"printed": "printed", "failed": "failed", "unknown": "needs_review"}[body["result"]]
        return 200, {"accepted": accepted, "status": job["status"]}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    v: Vendix

    def log_message(self, *_):
        pass

    def drop(self):
        self.close_connection = True

    def handle_any(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.path.startswith("/lento"):  # una imagen que nunca termina de bajar
            threading.Event().wait(40)
            return self.drop()
        path = self.path.removeprefix("/api/print-agent/v1")
        if self.v.down:
            return self.drop()
        if path == "/stream" and self.v.linked:
            return self.stream()
        with self.v.lock:
            status, data = self.v.answer(self.command, path, json.loads(body or b"{}"), self.headers["Authorization"])
        for end in [e for e in self.v.lose if path.endswith(e)]:
            self.v.lose.discard(end)
            return self.drop()
        if status == 200:
            data = {"success": True, "message": "ok", "data": data, "campo_nuevo": 1}
        else:
            data = {"success": False, **data}
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    do_GET = do_POST = do_PUT = handle_any

    def stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        mine = queue.Queue()
        for kind in ("jobs", "aviso-nuevo"):
            mine.put(kind)
        self.v.streams.add(mine)
        try:
            while (kind := mine.get()) is not None:
                raw = f'id: 1\ndata: {{"type":"{kind}"}}\n\n'.encode()
                self.wfile.write(b"%x\r\n%s\r\n" % (len(raw), raw))
                if kind == "revoked":
                    self.wfile.write(b"0\r\n\r\n")
                    break
        except OSError:
            pass
        self.v.streams.discard(mine)
        self.drop()
