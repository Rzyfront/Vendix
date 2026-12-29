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

from comparar import compare
from hojas import compare_sheets
from impresora_falsa import CUT, RASTER, draw
from rollo_falso import NARROW, ROLL_58, ROLL_80, only_long_rolls, read_pdf, set_paper
from vendix_falso import STORE, TOKEN, Vendix

ROOT = pathlib.Path(__file__).parent.parent
EXE = ROOT / "target/release/vendix-print.exe"
OUT = ROOT / "salida/evidencia/conectada"
SAMPLES = ROOT.parent / "backend/src/domains/store/print-formats/services/__tests__/__fixtures__/print-output-parity"
API, PAPER = 8099, 9101
NET = f"127.0.0.1:{PAPER}"
RAW, DRIVER, STUCK = "Prueba rapida", "Prueba diseno", "Prueba atascada"
# De rollo, con un controlador que ignora la medida pedida y usa su hoja.
EPSON, POS58, BY_HAND, UNKNOWN = "EPSON TM-T88V Receipt", "POS-58 barra", "TM-T88V a mano", "Tirilla sin marca"
TEXT, PDF = "Generic / Text Only", "Microsoft Print To PDF"
ROLLS = {EPSON: (TEXT, ROLL_80), POS58: (TEXT, ROLL_58), BY_HAND: (PDF, NARROW), UNKNOWN: (PDF, NARROW)}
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


def blank(data):
    """Milímetros sin tinta antes del primer punto y después del último."""
    rows, at = [], 0
    while (at := data.find(RASTER, at)) >= 0:
        stride, count = data[at + 4] | data[at + 5] << 8, data[at + 6] | data[at + 7] << 8
        rows += [any(data[at + 8 + stride * y : at + 8 + stride * (y + 1)]) for y in range(count)]
        at += 8 + stride * count
    return rows.index(True) / 8, rows[::-1].index(True) / 8


def main():
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    home = OUT / "equipo"
    data = home / "VendixPrint"
    data.mkdir(parents=True)
    settings = {
        "network": [f"red:{NET}"],
        "choices": {f"win:{RAW}": {"direct": True, "dpi": "180"}, f"win:{BY_HAND}": {"driver": True}},
        "server": f"http://127.0.0.1:{API}/api",
    }
    (data / "ajustes.json").write_text(json.dumps(settings), "utf-8")
    env = {**os.environ, "LOCALAPPDATA": str(home)}
    powershell(
        "Add-PrinterPort -Name muerta -PrinterHostAddress 127.0.0.1 -PortNumber 9199;"
        f"Add-Printer -Name '{STUCK}' -DriverName 'Microsoft Print To PDF' -PortName muerta"
    )
    only_long_rolls()
    for name, (driver, paper) in ROLLS.items():
        port = OUT / f"{name}.prn"
        powershell(
            f"Add-PrinterPort -Name '{port}';"
            f"Add-Printer -Name '{name}' -DriverName '{driver}' -PortName '{port}'"
        )
        set_paper(name, paper)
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
        _, epson = timed(simple(5), dpi=180)
        _, epson58 = timed(simple(5), paper=58, dpi=180)
        assert epson[epson.find(RASTER) + 4] == 64 and epson58[epson58.find(RASTER) + 4] == 45
        say("Una hoja de 80 mm en papel de 58 mm sale completa, más pequeña, a 203 y a 180 dpi")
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
        raw = (OUT / "windows-rapida.bin").read_bytes()
        assert raw.endswith(CUT)
        assert raw[raw.find(RASTER) + 4] == 64, "debía usar los 180 dpi elegidos en la app"
        say("Imprime en las de Windows, con su controlador y directo")

        # Controladores que ignoran la medida pedida: el tiquete empieza arriba y sale una vez
        def printed_jobs(name):
            query = f"Get-CimInstance Win32_PerfRawData_Spooler_PrintQueue -Filter \"Name='{name}'\""
            return int(powershell(f"({query}).TotalJobsPrinted") or 0)

        def through_html(name, html, end, **more):
            port = OUT / f"{name}.prn"
            port.unlink(missing_ok=True)
            finished(vendix.send(html, name, **more), "printed", 60)
            until(lambda: port.exists() and end in port.read_bytes()[-32:], 15, f"{name}: no salió completa")
            return port.read_bytes()

        def through(name, label, lines, end, **more):
            data = through_html(name, simple(lines), end, **more)
            (OUT / f"rollo-{name}-{label}.{'bin' if end == CUT else 'pdf'}").write_bytes(data)
            return data

        # La misma plantilla que en el navegador: mismo ancho, misma letra, nada cortado
        for line in compare(
            ticket,
            OUT / "comparacion",
            direct=lambda html, dpi: timed(html, dpi=dpi)[1],
            driver=lambda html: through_html(UNKNOWN, html, b"%%EOF"),
        ):
            say(line)

        sizes = {"muy corto": 1, "corto": 12, "largo": 90}
        for name, paper in ((EPSON, 80), (POS58, 58)):
            before, tall = printed_jobs(name), []
            for label, lines in sizes.items():
                raw = through(name, label, lines, CUT, paper=paper)
                assert raw.endswith(CUT) and raw.count(CUT) == 1, f"{name}: debía cortar una vez, al final"
                top, bottom = blank(raw)
                assert top <= 4 and bottom == 0, f"{name}, {label}: {top:.1f} mm en blanco antes y {bottom:.1f} después"
                tall.append(height(raw))
            assert tall == sorted(set(tall)) and tall[2] > 85 * tall[0] / 2, f"{name}: salió incompleta: {tall}"
            assert printed_jobs(name) == before + 3, f"{name}: cada hoja debía salir una vez"
        say("Con un controlador que usa su propia hoja, el tiquete va directo: empieza arriba, corta al final y sale una vez")

        for name in (BY_HAND, UNKNOWN):
            for label, lines in sizes.items():
                size, pages, top = read_pdf(through(name, label, lines, b"%%EOF"))
                assert size == (76, 127), f"{name}: papel de {size}"
                assert top < 10, f"{name}, {label}: empieza a {top:.0f} mm"
                assert (pages > 1) == (label == "largo"), f"{name}, {label}: {pages} páginas"
        say("Por el controlador, elegido a mano o sin saber la marca, también empieza arriba")

        # En carta nada cambia: el tiquete sigue donde WebView2 lo pone, en el centro.
        letter = folder / "windows-diseno.pdf"
        letter.unlink(missing_ok=True)
        finished(vendix.send(simple(1), DRIVER), "printed", 60)
        until(lambda: letter.exists() and b"%%EOF" in letter.read_bytes()[-32:], 15, "no salió en carta")
        size, pages, top = read_pdf(letter.read_bytes())
        assert size == (216, 279) and pages == 1 and 95 < top < 115, (size, pages, top)
        say(f"En carta sigue igual: WebView2 centra la hoja y empieza a {top:.0f} mm")

        # Hojas: cotización de varias páginas, igual que en el navegador
        quotation = (SAMPLES / "factory-quotation.html").read_text("utf-8")

        def sheet(html, page, name=DRIVER, **more):
            return vendix.send(html, name, title="Cotización", paper=216, page=page, **more)

        def sheet_pdf(html, page):
            letter.unlink(missing_ok=True)
            finished(sheet(html, page), "printed", 90)
            until(lambda: letter.exists() and b"%%EOF" in letter.read_bytes()[-32:], 20, "la hoja no salió completa")
            return letter.read_bytes()

        for line in compare_sheets(quotation, OUT / "hojas", sheet_pdf):
            say(line)
        page = {"width_mm": 215.9, "height_mm": 279.4, "margins": dict.fromkeys(("top", "right", "bottom", "left"), 18)}
        before = printed_jobs(DRIVER)
        finished(sheet(quotation, page, copies=2), "printed", 90)
        assert printed_jobs(DRIVER) == before + 2, "debían salir dos copias"
        before, sheets = printed_jobs(EPSON), len(printer.sheets)
        wrong = sheet(quotation, page, EPSON)
        finished(wrong, "failed")
        assert "216 × 279" in wrong["error"] and printed_jobs(EPSON) == before, wrong["error"]
        network = sheet(quotation, page, NET)
        finished(network, "failed")
        assert "solo imprime en rollo" in network["error"] and len(printer.sheets) == sheets, network["error"]
        say("Dos copias salen dos veces; en una impresora de rollo o de red avisa y no manda nada")
        say(f"  Vendix recibe: {wrong['error']}")

        journal = (data / "registro.txt").read_text("utf-8")
        assert "Hoja de 216 × 279 mm, vertical, con el papel que tiene la impresora" in journal
        for name, way in (
            (EPSON, "directo, sin controlador, elegido por la app"),
            (BY_HAND, "con su controlador, elegido a mano"),
            (UNKNOWN, "con su controlador"),
        ):
            assert f"{name} · Vía: {way}. La hoja mide" in journal, f"{name}: el registro no dice su vía"
        assert "el controlador aceptó 80 × 297 mm" in journal, "el registro no dice el papel aceptado"
        say("El registro dice por qué vía salió y qué papel aceptó el controlador")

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
    draw(OUT)
    draw(OUT / "comparacion")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
