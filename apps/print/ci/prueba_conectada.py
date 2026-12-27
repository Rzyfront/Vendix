"""Prueba el .exe de verdad vinculado a un Vendix de mentira, con impresoras de mentira.

Cada caso es algo que pasa en un restaurante: se cae internet, se acaba el papel, se
cierra la app a mitad. Lo que se revisa siempre es lo mismo: cada hoja sale una vez.
"""

import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import threading
import time

from impresora_falsa import CUT, RASTER, draw
from rollo_falso import set_roll
from vendix_falso import STORE, TOKEN, Vendix

ROOT = pathlib.Path(__file__).parent.parent
EXE = ROOT / "target/release/vendix-print.exe"
OUT = ROOT / "salida/evidencia/conectada"
SAMPLES = ROOT.parent / "backend/src/domains/store/print-formats/services/__tests__/__fixtures__/print-output-parity"
API, PAPER = 8099, 9101
NET = f"127.0.0.1:{PAPER}"
RAW, DRIVER, STUCK = "Prueba rapida", "Prueba diseno", "Prueba atascada"
EXPLORE = [(f"{n} {k}", d) for k, d in (("gen", "Generic / Text Only"), ("pdf", "Microsoft Print To PDF")) for n in ("EPSON TM-T88V", "TM-T88V mano", "Tirilla")]
log = []


def say(text):
    print(text, flush=True)
    log.append(text)


def until(condition, seconds, failure):
    end = time.monotonic() + seconds
    while not condition():
        if time.monotonic() > end:
            raise AssertionError(failure)
        time.sleep(0.02)


def powershell(command):
    run = subprocess.run(["powershell", "-NoProfile", "-Command", command], capture_output=True, text=True)
    if run.returncode:
        raise AssertionError(f"{command}: {run.stderr}")
    return run.stdout.strip()


class Printer:
    """Impresora de red. Guarda lo que recibe y a qué hora empezó a recibirlo."""

    def __init__(self):
        self.sheets = []
        self.paper = True
        server = socket.create_server(("127.0.0.1", PAPER))
        threading.Thread(target=self.listen, args=(server,), daemon=True).start()

    def listen(self, server):
        while True:
            conn, _ = server.accept()
            data, at = b"", None
            with conn:
                try:
                    while chunk := conn.recv(65536):
                        if len(chunk) == 3 and chunk[:2] == b"\x10\x04":
                            conn.sendall(b"\x12" if self.paper else b"\x72")
                        else:
                            at = at or time.monotonic()
                            data += chunk
                except OSError:
                    pass
            if data:
                self.sheets.append((at, data))
                (OUT / f"hoja-{len(self.sheets):02}.bin").write_bytes(data)


def simple(lines, extra=""):
    rows = "".join(f"<div>Plato {i} con piña</div>" for i in range(lines))
    return (
        "<!DOCTYPE html><html><head><style>@page{size:80mm auto;margin:1.5mm 4mm}"
        ".print-container{width:72mm;font:12pt Arial}</style></head>"
        f'<body><div class="print-container">{rows}{extra}</div></body></html>'
    )


def height(data):
    """Alto de la hoja en puntos, sumando sus franjas."""
    total = at = 0
    while (at := data.find(RASTER, at)) >= 0:
        rows = data[at + 6] | data[at + 7] << 8
        total += rows
        at += 8 + (data[at + 4] | data[at + 5] << 8) * rows
    return total


def main():
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    home = OUT / "equipo"
    data = home / "VendixPrint"
    data.mkdir(parents=True)
    settings = {
        "network": [f"red:{NET}"],
        "choices": {f"win:{RAW}": {"direct": True}, "win:TM-T88V mano gen": {"driver": True}, "win:TM-T88V mano pdf": {"driver": True}},
        "server": f"http://127.0.0.1:{API}/api",
    }
    (data / "ajustes.json").write_text(json.dumps(settings), "utf-8")
    env = {**os.environ, "LOCALAPPDATA": str(home)}
    powershell(
        "Add-PrinterPort -Name muerta -PrinterHostAddress 127.0.0.1 -PortNumber 9199;"
        f"Add-Printer -Name '{STUCK}' -DriverName 'Microsoft Print To PDF' -PortName muerta"
    )
    for name, driver in EXPLORE:
        file = OUT / f"{name}.bin"
        powershell(f"Add-PrinterPort -Name '{file}'; Add-Printer -Name '{name}' -DriverName '{driver}' -PortName '{file}'")
        try:
            set_roll(name, 80, 297)
        except Exception as e:
            print("ROLLO", name, repr(e), flush=True)
    vendix, printer = Vendix(API), Printer()

    def start():
        return subprocess.Popen([EXE, "--segundo-plano"], env=env)

    def link(code):
        return subprocess.run([EXE, "--vincular", code], env=env, timeout=60).returncode

    def finished(job, status, seconds=30):
        until(
            lambda: job["status"] == status,
            seconds,
            f"trabajo {job['id']}: quedó {job['status']} ({job['error']}) y debía quedar {status}",
        )

    kitchen = (SAMPLES / "factory-kitchen_ticket.html").read_text("utf-8")
    ticket = (SAMPLES / "factory-pos_sale_ticket.html").read_text("utf-8")

    # 1 · Vincular
    assert link("ZZZZ-9999") == 1, "un código equivocado no puede vincular"
    assert not (data / "vinculo.bin").exists()
    assert link("abcd-2345") == 0, "el código correcto debe vincular"
    assert TOKEN.encode() not in (data / "vinculo.bin").read_bytes(), "el token quedó a la vista"
    app = start()
    try:
        until(lambda: vendix.printers, 30, "no informó sus impresoras")
        seen = {p["key"]: p for p in vendix.printers}
        assert {NET, RAW, DRIVER, STUCK} <= seen.keys(), seen.keys()
        assert seen[NET]["connection"] == "network" and seen[NET]["is_available"]
        until(lambda: vendix.streams, 15, "no abrió los avisos en vivo")
        say("Vincula, guarda el token cifrado e informa sus impresoras")

        # 2 · Hojas de verdad de Vendix
        def timed(html, **more):
            sent = time.monotonic()
            before = len(printer.sheets)
            job = vendix.send(html, NET, **more)
            finished(job, "printed", 60)
            assert len(printer.sheets) == before + 1, "debía salir una hoja"
            at, raw = printer.sheets[-1]
            assert raw.endswith(CUT)
            return at - sent, raw

        first, _ = timed(kitchen)
        say(f"Primera comanda tras abrir: {first:.2f} s hasta la impresora")
        took, raw = timed(ticket, title="Ticket", copies=2)
        assert raw.count(CUT) == 2, "dos copias, dos cortes"
        say(f"Ticket con dos copias: {took:.2f} s")
        times = [timed(kitchen)[0] for _ in range(5)]
        say(f"Comandas siguientes: {min(times):.2f} a {max(times):.2f} s")
        _, wide = timed(simple(5))
        _, narrow = timed(simple(5), paper=58)
        assert wide[wide.find(RASTER) + 4] == 72 and narrow[narrow.find(RASTER) + 4] == 48
        assert height(narrow) < height(wide), "en 58 mm se reduce completa, no se corta"
        say("Una hoja de 80 mm en papel de 58 mm sale completa, más pequeña")
        _, big = timed(simple(3, "<!--" + "x" * 2_500_000 + "-->"))
        assert height(big) < height(wide)
        say("Una hoja de más de 2 MB sale")

        memory = powershell(
            "$web = Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" |"
            " Where-Object CommandLine -like '*VendixPrint*';"
            f"$ids = @({app.pid}) + @($web.ProcessId);"
            "[int]((Get-Process -Id $ids | Measure-Object PrivateMemorySize64 -Sum).Sum / 1MB)"
        )
        say(f"Memoria mientras imprime, sin ventana: {memory} MB")

        # 3 · Varias seguidas: en orden y una vez
        before = len(printer.sheets)
        jobs = [vendix.send(simple(4 + 4 * i), NET) for i in range(6)]
        for job in jobs:
            finished(job, "printed", 60)
        heights = [height(raw) for _, raw in printer.sheets[before:]]
        assert len(heights) == 6 and heights == sorted(heights) and len(set(heights)) == 6, heights
        say("Seis comandas seguidas salen en orden y una sola vez")

        # 4 · Sin papel
        before = len(printer.sheets)
        printer.paper = False
        job = vendix.send(kitchen, NET)
        finished(job, "failed")
        assert "sin papel" in job["error"] and len(printer.sheets) == before
        printer.paper = True
        vendix.retry(job)
        finished(job, "printed")
        assert len(printer.sheets) == before + 1 and job["claims"] == 2
        say("Sin papel avisa y no manda nada; «Reintentar» la imprime una vez")

        # 5 · Internet se cae con la hoja a mitad de camino
        before = len(printer.sheets)
        vendix.after_start = vendix.cut_internet
        # El permiso sale antes del corte: la respuesta de esta petición sí llega.
        job = vendix.send(kitchen, NET)
        until(lambda: len(printer.sheets) > before, 30, "no imprimió sin internet")
        time.sleep(4)
        assert job["status"] == "sent"
        vendix.restore_internet()
        finished(job, "printed", 45)
        vendix.lose.add("/result")
        second = vendix.send(kitchen, NET)
        finished(second, "printed", 45)
        until(lambda: not vendix.lose, 5, "no se perdió la respuesta")
        vendix.lose.add("/start")
        third = vendix.send(kitchen, NET)
        finished(third, "printed", 45)
        time.sleep(3)
        assert len(printer.sheets) == before + 3, "cada una debía salir una vez"
        say("Con internet cortado antes o después de imprimir, cada hoja sale una vez")

        # 6 · Un logo que no baja
        slow = simple(3, f'<img src="http://127.0.0.1:{API}/lento.png">')
        took, _ = timed(slow)
        assert took < 20
        say(f"Con un logo que nunca baja, la comanda sale a los {took:.1f} s")

        # 7 · Se cierra a mitad de una impresión
        before = len(printer.sheets)
        job = vendix.send(slow, NET)
        until(lambda: job["started"], 15, "no empezó")
        time.sleep(1)
        app.kill()
        app.wait()
        app = start()
        finished(job, "needs_review", 30)
        time.sleep(3)
        assert len(printer.sheets) == before, "no debía imprimirla sola"
        vendix.retry(job)
        finished(job, "printed", 60)
        assert len(printer.sheets) == before + 1
        say("Cerrada a mitad de una hoja: pregunta, y solo sale al reintentar")

        # 8 · Apagada mientras llegan pedidos
        app.kill()
        app.wait()
        jobs = [vendix.send(kitchen, NET) for _ in range(4)]
        before = len(printer.sheets)
        app = start()
        for job in jobs:
            finished(job, "printed", 60)
        assert len(printer.sheets) == before + 4
        say("Lo que llegó con el equipo apagado sale al abrir, una vez")

        # 9 · Impresoras instaladas en Windows
        folder = OUT.parent
        for name, file in ((DRIVER, "windows-diseno.pdf"), (RAW, "windows-rapida.bin")):
            (folder / file).unlink(missing_ok=True)
            finished(vendix.send(kitchen, name), "printed", 60)
            until(lambda f=folder / file: f.exists() and f.stat().st_size, 10, f"no salió {file}")
            shutil.copy(folder / file, OUT / file)
        assert (OUT / "windows-rapida.bin").read_bytes().endswith(CUT)
        say("Imprime en las de Windows, con su controlador y directo")

        for name, _ in EXPLORE:
            for k, html in (("corto", simple(1)), ("medio", kitchen), ("largo", simple(90))):
                file = OUT / f"{name}.bin"
                file.unlink(missing_ok=True)
                try:
                    finished(vendix.send(html, name), "printed", 60)
                    until(lambda: file.exists() and file.stat().st_size, 10, f"no salió {file}")
                    time.sleep(1)
                    shutil.copy(file, OUT / f"x-{name}-{k}.{'pdf' if 'pdf' in name else 'bin'}")
                    print("EXPLORA", name, k, file.stat().st_size, file.read_bytes()[:60], flush=True)
                except Exception as e:
                    print("EXPLORA", name, k, repr(e), flush=True)
            file.unlink(missing_ok=True)

        slow_job = vendix.send(kitchen, STUCK)
        until(lambda: slow_job["started"], 20, "no empezó")
        time.sleep(3)
        took, _ = timed(kitchen)
        assert slow_job["status"] == "sent", "la atascada no debía haber terminado"
        until(lambda: slow_job["status"] in ("failed", "needs_review"), 120, "no avisó que se atascó")
        left = powershell(f"@(Get-PrintJob -PrinterName '{STUCK}').Count")
        assert left == "0", f"quedaron {left} trabajos que saldrían después"
        say(f"Una impresora que no responde no frena a las demás ({took:.2f} s) y su hoja no queda en cola")
        say(f"  Vendix recibe: {slow_job['status']} · {slow_job['error']}")

        # Cerrada con la hoja esperando en la cola de Windows: no puede salir después
        waiting = f"@(Get-PrintJob -PrinterName '{STUCK}').Count"
        job = vendix.send(kitchen, STUCK, copies=2)
        until(lambda: powershell(waiting) == "2", 40, "no llegaron las dos copias a la cola de Windows")
        app.kill()
        app.wait()
        assert job["status"] == "sent" and powershell(waiting) == "2", "la cola debía conservar las dos copias"
        app = start()
        finished(job, "needs_review", 40)
        left = powershell(waiting)
        assert left == "0", f"quedaron {left} trabajos que saldrían además del reintento"
        say("Cerrada con la hoja en la cola de Windows: al abrir la quita y pregunta")

        pause = f"Get-CimInstance Win32_Printer -Filter \"Name='{RAW}'\" | Invoke-CimMethod -MethodName "
        powershell(pause + "Pause")
        job = vendix.send(kitchen, RAW)
        finished(job, "failed")
        powershell(pause + "Resume")
        assert "en pausa" in job["error"], job["error"]
        say("Una impresora en pausa avisa y no recibe nada")

        # 10 · La ventana, vinculada
        subprocess.run([EXE], env=env, timeout=30)
        time.sleep(6)
        subprocess.run(["powershell", "-ExecutionPolicy", "Bypass", "-File", ROOT / "ci/captura.ps1", OUT / "ventana.png"], check=True)

        # 11 · Desvincular desde Vendix
        vendix.revoke()
        until(lambda: not (data / "vinculo.bin").exists(), 20, "no olvidó el vínculo")
        job = vendix.send(kitchen, NET)
        time.sleep(3)
        assert job["status"] == "pending"
        subprocess.run(["powershell", "-ExecutionPolicy", "Bypass", "-File", ROOT / "ci/captura.ps1", OUT / "sin-vincular.png"], check=True)
        say("Desvinculada en Vendix deja de imprimir y borra el token")

        assert not vendix.problems, vendix.problems
        assert vendix.beats > 1
        assert app.poll() is None, "la app se cerró sola"
        written = "".join(f.read_text("utf-8", "ignore") for f in (data / "cola").glob("*.json"))
        assert "print-container" not in written, "quedaron documentos de clientes en el disco"
        assert STORE in (data / "registro.txt").read_text("utf-8")
    finally:
        app.kill()
        app.wait()
        registro = data / "registro.txt"
        if registro.exists():
            shutil.copy(registro, OUT)
            print(registro.read_text("utf-8"))
        time.sleep(1)
        shutil.rmtree(home, ignore_errors=True)
        (OUT / "resumen.txt").write_text("\n".join(log), "utf-8")
    # draw(OUT)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
