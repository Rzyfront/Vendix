"""Prueba el APK en un emulador, vinculado a un Vendix de mentira y con una impresora de
red de mentira: los mismos de `apps/print/ci`.

  prueba_android.py <apk> <apk siguiente> <carpeta de evidencia> [--corta]

El «siguiente» es la misma app con un número de versión mayor y la misma firma.

`--corta`: lo indispensable, para comprobar la versión de Android más vieja.
Lo que se revisa siempre es lo mismo: cada hoja sale una vez.
"""

import json
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree

ROOT = pathlib.Path(__file__).parent.parent
sys.path.insert(0, str(ROOT.parent / "print/ci"))

import comparar  # noqa: E402
import prueba_conectada  # noqa: E402
from impresora_falsa import CUT, RASTER, draw  # noqa: E402
from prueba_conectada import API, NET, PAPER, SAMPLES, height, simple, until  # noqa: E402
from vendix_falso import CODE, STORE, TOKEN, Vendix  # noqa: E402

APP = "online.vendix.print"
DATA = f"/data/data/{APP}/no_backup"
DEAF = 8443  # acepta la conexión y no contesta nunca

APK, NEXT, OUT = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]).resolve()
SHORT = "--corta" in sys.argv
log = []


def say(text):
    print(text, flush=True)
    log.append(text)


def adb(*command, check=True):
    run = subprocess.run(["adb", *map(str, command)], capture_output=True, timeout=180)
    if check and run.returncode:
        raise AssertionError(f"adb {command}: {run.stdout.decode()} {run.stderr.decode()}")
    return run.stdout


def shell(command, check=True):
    return adb("shell", command, check=check).decode("utf-8", "replace").strip()


def picture(name):
    (OUT / f"{name}.png").write_bytes(adb("exec-out", "screencap", "-p"))


def nodes():
    # Mientras algo se mueve en la pantalla no hay nada que leer: se vuelve a intentar.
    raw = adb("exec-out", "uiautomator", "dump", "/dev/tty", check=False).decode("utf-8", "replace")
    found = re.search(r"<\?xml.*</hierarchy>", raw, re.S)
    return list(xml.etree.ElementTree.fromstring(found.group()).iter("node")) if found else []


def seen(text):
    return any(text in n.get("text", "") for n in nodes())


def tap(*, text=None, id=None):
    hit, before = [], None

    def look():
        nonlocal before
        hit[:] = [
            n
            for n in nodes()
            if (text and n.get("text", "").lower() == text.lower())
            or (id and n.get("resource-id") == f"{APP}:id/{id}")
        ]
        # Dos veces en el mismo sitio: ya no se mueve por el teclado ni por un cuadro que abre.
        last, before = before, hit and hit[0].get("bounds")
        return hit and last == before

    until(look, 30, f"no se ve {text or id}")
    left, top, right, bottom = map(int, re.findall(r"\d+", hit[0].get("bounds")))
    shell(f"input tap {(left + right) // 2} {(top + bottom) // 2}")


def box(id):
    [node] = [n for n in nodes() if n.get("resource-id") == f"{APP}:id/{id}"]
    return map(int, re.findall(r"\d+", node.get("bounds")))


def look_of(level):
    """El logo y la etiqueta del encabezado en pantalla angosta con letra grande, y en oscuro."""
    screen = int(re.findall(r"(\d+)x\d+", shell("wm size"))[-1])
    for name, scale in (("angosta", 1.0), ("angosta-letra-grande", 1.3), ("angosta-letra-maxima", 2.0)):
        # 320 dp de ancho: el celular más angosto.
        shell(f"wm density {screen * 160 // 320}; settings put system font_scale {scale}")
        time.sleep(3)
        until(lambda: seen("Sin vincular"), 30, f"no se ve la etiqueta: {name}")
        picture(f"encabezado-{name}")
        left, top, right, bottom = box("conexion")
        t_left, t_top, t_right, t_bottom = box("titulo")
        margin = screen * 16 // 320
        assert left >= margin and right <= screen - margin, f"{name}: la etiqueta se sale"
        assert right - left > 2 * (bottom - top), f"{name}: la etiqueta se parte"
        assert t_right - t_left > 3 * (t_bottom - t_top), f"{name}: el título se parte"
        assert left >= t_right or top >= t_bottom, f"{name}: la etiqueta tapa el título"
    shell("wm density reset; settings put system font_scale 1.0")
    if level >= 29:
        # Algunas marcas oscurecen por su cuenta las apps claras.
        shell("setprop debug.hwui.force_dark true; cmd uimode night yes")
        shell(f"am force-stop {APP}; am start -W -n {APP}/.MainActivity")
        until(lambda: seen("Sin vincular"), 60, "no abrió en oscuro")
        time.sleep(2)
        picture("encabezado-oscuro")
        shell("setprop debug.hwui.force_dark false; cmd uimode night no")
    shell(f"am start -W -a android.settings.APPLICATION_DETAILS_SETTINGS -d package:{APP}")
    time.sleep(3)
    picture("icono")
    shell("input keyevent KEYCODE_HOME")
    shell(f"am force-stop {APP}; am start -n {APP}/.MainActivity")
    for i in range(4):
        picture(f"arranque-{i}")
    until(lambda: seen("Sin vincular"), 60, "no volvió a abrir")
    say("El logo y la etiqueta caben en 320 dp con letra normal, grande y máxima")


def running():
    return shell(f"pidof {APP}", check=False)


def on_duty():
    """El servicio está en primer plano."""
    return "isForeground=true" in shell(f"dumpsys activity services {APP}")


def wire():
    """El emulador ve a estos servidores en su propio 127.0.0.1."""
    until(lambda: b"root" in adb("root", check=False), 60, "sin permiso de administrador")
    time.sleep(3)
    adb("wait-for-device")
    for port in (API, PAPER, DEAF):
        adb("reverse", f"tcp:{port}", f"tcp:{port}")


def listen_without_answering():
    server, held = socket.create_server(("127.0.0.1", DEAF)), []

    def keep():
        while True:
            held.append(server.accept())

    threading.Thread(target=keep, daemon=True).start()


def main():
    shutil.rmtree(OUT, ignore_errors=True)
    OUT.mkdir(parents=True)
    prueba_conectada.OUT = OUT
    comparar.EDGE = pathlib.Path(shutil.which("google-chrome"))
    listen_without_answering()
    vendix, printer = Vendix(API), prueba_conectada.Printer()
    wire()
    # El emulador es lento y su pantalla de inicio a veces se cuelga: que su aviso no tape la app.
    shell("settings put global hide_error_dialogs 1; am force-stop com.google.android.apps.nexuslauncher")
    adb("install", "-r", APK)
    level = int(shell("getprop ro.build.version.sdk"))
    if level >= 33:
        shell(f"pm grant {APP} android.permission.POST_NOTIFICATIONS")
    shell("settings put system screen_off_timeout 1800000; wm dismiss-keyguard; input keyevent KEYCODE_WAKEUP")

    # Solo se cambia a dónde se conecta; lo demás se hace tocando la pantalla.
    settings = {"server": f"http://127.0.0.1:{API}/api"}
    (OUT / "ajustes.json").write_text(json.dumps(settings), "utf-8")
    adb("push", OUT / "ajustes.json", "/data/local/tmp/ajustes.json")
    shell(
        f"mkdir -p {DATA} && cp /data/local/tmp/ajustes.json {DATA}/ && "
        f"chown -R $(stat -c %u:%g /data/data/{APP}) {DATA} && restorecon -R {DATA}"
    )

    def finished(job, status, seconds=40):
        until(
            lambda: job["status"] == status,
            seconds,
            f"trabajo {job['id']}: quedó {job['status']} ({job['error']}) y debía quedar {status}",
        )

    def timed(html, **more):
        sent, before = time.monotonic(), len(printer.sheets)
        finished(vendix.send(html, NET, **more), "printed", 60)
        assert len(printer.sheets) == before + 1, "debía salir una hoja"
        at, raw = printer.sheets[-1]
        assert raw.endswith(CUT)
        return at - sent, raw

    kitchen = (SAMPLES / "factory-kitchen_ticket.html").read_text("utf-8")
    ticket = (SAMPLES / "factory-pos_sale_ticket.html").read_text("utf-8")

    try:
        # 1 · Vincular
        shell(f"am start -W -n {APP}/.MainActivity")
        until(lambda: seen("Vincular con Vendix"), 60, "no abrió")
        assert not on_duty(), "sin vínculo no debe quedarse encendida"
        picture("1-sin-vincular")
        look_of(level)

        # Agregar la impresora: primero de 58 mm, y luego otra vez de 80
        def add(paper):
            tap(id="agregar")
            tap(text="Red o wifi")
            tap(text="Dirección IP, por ejemplo 192.168.1.50")
            shell("input text 127.0.0.1")
            tap(text="9100")
            shell("input keyevent KEYCODE_MOVE_END KEYCODE_DEL KEYCODE_DEL KEYCODE_DEL KEYCODE_DEL")
            shell(f"input text {PAPER}")
            tap(text="Seguir")
            tap(text=f"{paper} · automático")
            until(lambda: seen("Imprimir prueba"), 20, "no agregó la impresora")

        add("58 mm")
        assert any(n.get("text") == "58 mm" for n in nodes()), "no quedó con el papel elegido"
        tap(id="quitar")
        until(lambda: seen("¿Quitar"), 20, "no preguntó antes de quitar")
        tap(text="Quitar")
        until(lambda: seen("Agrega tu impresora"), 20, "no la quitó")
        add("80 mm")

        def pair(code):
            tap(id="codigo")
            shell(f"input text {code}")
            tap(id="vincular")

        pair("ZZZZ9999")
        until(lambda: seen("El código no sirve"), 30, "no avisó del código malo")
        pair(CODE)
        until(lambda: vendix.printers, 40, "no informó sus impresoras")
        until(lambda: seen(STORE), 20, "no muestra la tienda")
        [reported] = vendix.printers
        assert reported["key"] == NET and reported["connection"] == "network" and reported["is_available"], reported
        until(lambda: vendix.streams, 15, "no abrió los avisos en vivo")
        until(on_duty, 10, "el servicio no quedó activo")
        assert TOKEN.encode() not in adb("exec-out", "cat", f"{DATA}/vinculo.bin"), "el token quedó a la vista"
        picture("2-vinculada")
        say(f"Android {level}: vincula, guarda el token cifrado e informa su impresora")

        # 2 · La prueba de la pantalla
        tap(text="Imprimir prueba")
        until(lambda: printer.sheets, 60, "no salió la prueba")
        until(lambda: seen("Prueba enviada"), 20, "no avisó que envió la prueba")

        # 3 · Hojas de verdad de Vendix
        first, _ = timed(kitchen)
        took, raw = timed(ticket, title="Ticket", copies=2)
        assert raw.count(CUT) == 2, "dos copias, dos cortes"
        times = [timed(kitchen)[0] for _ in range(5)]
        say(f"Comandas: {first:.2f} s la primera, {min(times):.2f} a {max(times):.2f} s las siguientes")

        def stride(raw):
            return raw[raw.find(RASTER) + 4]

        _, wide = timed(simple(5))
        _, narrow = timed(simple(5), paper=58)
        assert (stride(wide), stride(narrow)) == (72, 48) and height(narrow) < height(wide)
        assert stride(timed(simple(5), dpi=180)[1]) == 64
        assert stride(timed(simple(5), paper=58, dpi=180)[1]) == 45
        say("80 y 58 mm, a 203 y a 180 dpi, con los puntos de cada cabezal")

        # 4 · La hoja no ejecuta nada ni lleva a otra parte
        trick = (
            "<script>document.querySelector('.print-container').append('x'.repeat(5000))</script>"
            '<img src="x:" onerror="document.body.append(\'x\'.repeat(5000))">'
            f'<img src="file://{DATA}/ajustes.json">'
        )
        _, raw = timed(simple(5, trick))
        assert abs(height(raw) - height(wide)) < 60, "la hoja ejecutó su propio código"
        _, raw = timed(simple(5).replace("<head>", '<head><meta http-equiv="refresh" content="0;url=https://example.com">'))
        assert height(raw) == height(wide), "la hoja navegó a otro sitio"
        say("Una hoja con código o que quiere ir a otro sitio sale igual y no lo logra")

        if not SHORT:
            # La misma plantilla que en el navegador: mismo ancho, misma letra, nada cortado
            for line in comparar.compare(
                ticket,
                OUT / "comparacion",
                direct=lambda html, dpi: timed(html, dpi=dpi)[1],
                # No hay controlador en Android: aquí solo se compara el envío directo.
                driver=lambda html: comparar.browser(html, OUT / "comparacion"),
            )[:-1]:
                say(line)

        # 5 · Pantalla apagada, con Android ahorrando batería
        shell("input keyevent KEYCODE_HOME")
        shell(f"dumpsys deviceidle whitelist +{APP}; dumpsys battery unplug; input keyevent KEYCODE_SLEEP")
        time.sleep(2)
        shell("dumpsys deviceidle force-idle", check=False)
        time.sleep(20)
        took, _ = timed(kitchen)
        assert "mWakefulness=Awake" not in shell("dumpsys power"), "la pantalla debía seguir apagada"
        say(f"Con la pantalla apagada y Android en reposo: {took:.2f} s")

        # 6 · Varias seguidas: en orden y una vez
        before = len(printer.sheets)
        jobs = [vendix.send(simple(4 + 4 * i), NET) for i in range(6)]
        for job in jobs:
            finished(job, "printed", 60)
        heights = [height(raw) for _, raw in printer.sheets[before:]]
        assert len(heights) == 6 and heights == sorted(set(heights)), heights
        say("Seis comandas seguidas salen en orden y una sola vez")

        # 7 · Sin papel
        before = len(printer.sheets)
        printer.paper = False
        job = vendix.send(kitchen, NET, title="Comanda Mesa 4")
        finished(job, "failed")
        assert "sin papel" in job["error"] and len(printer.sheets) == before
        assert "Comanda Mesa 4" in shell("dumpsys notification --noredact"), "no avisó en el equipo"
        printer.paper = True
        vendix.retry(job)
        finished(job, "printed")
        assert len(printer.sheets) == before + 1 and job["claims"] == 2
        say("Sin papel avisa y no manda nada; «Reintentar» la imprime una vez")

        # 8 · Internet se cae antes o después de imprimir
        before = len(printer.sheets)
        vendix.after_start = vendix.cut_internet
        job = vendix.send(kitchen, NET)
        until(lambda: len(printer.sheets) > before, 30, "no imprimió sin internet")
        time.sleep(4)
        assert job["status"] == "sent"
        waiting = [vendix.send(kitchen, NET) for _ in range(2)]
        vendix.restore_internet()
        for j in (job, *waiting):
            finished(j, "printed", 60)
        for lost in ("/result", "/start"):
            vendix.lose.add(lost)
            finished(vendix.send(kitchen, NET), "printed", 60)
            until(lambda: not vendix.lose, 40, "no se perdió la respuesta")
        time.sleep(3)
        assert len(printer.sheets) == before + 5, "cada una debía salir una vez"
        say("Si se va internet y vuelve, salen las pendientes una sola vez")

        # 9 · Un logo que no baja, y la app cerrada de golpe con esa hoja a mitad
        slow = simple(3, f'<img src="https://127.0.0.1:{DEAF}/lento.png">')
        took, _ = timed(slow)
        assert 10 < took < 25, took
        say(f"Con un logo que nunca baja, la comanda sale a los {took:.1f} s")
        before, old = len(printer.sheets), running()
        job = vendix.send(slow, NET)
        until(lambda: job["started"], 15, "no empezó")
        time.sleep(1)
        shell(f"kill -9 {old}")
        until(lambda: running() not in ("", old), 60, "Android no la volvió a abrir")
        finished(job, "needs_review", 40)
        time.sleep(3)
        assert len(printer.sheets) == before, "no debía imprimirla sola"
        vendix.retry(job)
        finished(job, "printed", 60)
        assert len(printer.sheets) == before + 1
        say("Cerrada a mitad de una hoja: vuelve sola, pregunta, y solo sale al reintentar")

        if not SHORT:
            # 10 · Reiniciar el equipo, sin abrir la app
            before = len(printer.sheets)
            adb("reboot")
            time.sleep(5)
            jobs = [vendix.send(kitchen, NET) for _ in range(3)]
            adb("wait-for-device")
            until(lambda: shell("getprop sys.boot_completed", check=False) == "1", 240, "no encendió")
            wire()
            for job in jobs:
                finished(job, "printed", 180)
            assert len(printer.sheets) == before + 3
            assert on_duty()
            say("Tras reiniciar imprime lo que llegó mientras estaba apagado, sin abrir la app")

        # 11 · Una versión nueva encima, sin desinstalar ni abrir la app
        def version():
            return int(re.search(r"versionCode=(\d+)", shell(f"dumpsys package {APP}")).group(1))

        before, old = len(printer.sheets), version()
        adb("install", "-r", NEXT)
        assert version() == old + 1, "no quedó la versión nueva"
        finished(vendix.send(kitchen, NET), "printed", 60)
        assert len(printer.sheets) == before + 1 and on_duty()
        shell("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
        shell(f"am start -W -n {APP}/.MainActivity")
        until(lambda: seen(STORE) and seen("Conectado"), 60, "perdió el vínculo al actualizar")
        until(lambda: any(n.get("resource-id") == f"{APP}:id/quitar" for n in nodes()), 20, "perdió la impresora al actualizar")
        picture("actualizada")
        say("Una versión nueva se instala encima, conserva el vínculo y la impresora, e imprime sin abrirla")

        memory = re.search(r"TOTAL(?: PSS)?:?\s+(\d+)", shell(f"dumpsys meminfo {APP}"))
        say(f"Memoria de la app: {int(memory.group(1)) // 1024} MB")

        # 12 · La pantalla con todo
        shell("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard")
        if level >= 33:  # antes no hay permiso que quitar; quitarlo cierra la app
            shell(f"pm revoke {APP} android.permission.POST_NOTIFICATIONS")
            shell(f"am start -W -n {APP}/.MainActivity")
            until(lambda: seen("Avisos apagados"), 30, "no dijo que los avisos están apagados")
            picture("avisos-apagados")
            tap(id="avisos_abrir")
            until(lambda: "com.android.settings" in {n.get("package") for n in nodes()}, 30, "no abrió los ajustes")
            shell(f"pm grant {APP} android.permission.POST_NOTIFICATIONS; input keyevent KEYCODE_HOME")
            time.sleep(2)
        shell(f"am start -W -n {APP}/.MainActivity")
        until(lambda: nodes() and not seen("Avisos apagados"), 30, "siguió diciendo que los avisos están apagados")
        until(lambda: seen("Últimas impresiones") or seen("Impresoras"), 60, "no volvió a abrir")
        time.sleep(2)
        picture("3-con-impresiones")
        shell("input swipe 300 1200 300 300 300")
        time.sleep(1)
        picture("4-abajo")
        shell("input swipe 300 300 300 1200 300")
        tap(id="ajustar")
        time.sleep(1)
        picture("5-papel")
        shell("input keyevent KEYCODE_BACK")
        shell("cmd statusbar expand-notifications", check=False)
        time.sleep(2)
        picture("6-avisos")
        shell("cmd statusbar collapse", check=False)

        # 13 · Desvincular desde Vendix
        vendix.revoke()
        until(lambda: "vinculo.bin" not in shell(f"ls {DATA}"), 30, "no olvidó el vínculo")
        job = vendix.send(kitchen, NET)
        until(lambda: not on_duty(), 20, "el servicio debía apagarse")
        assert job["status"] == "pending"
        say("Desvinculada en Vendix deja de imprimir, borra el token y apaga el servicio")

        assert not vendix.problems, vendix.problems
        assert f"ANR in {APP}".encode() not in adb("logcat", "-d"), "la app se colgó"
        assert "print-container" not in shell(f"cat {DATA}/cola/*.json"), "quedaron documentos de clientes"
    finally:
        (OUT / "registro.txt").write_bytes(adb("exec-out", "cat", f"{DATA}/registro.txt", check=False))
        (OUT / "logcat.txt").write_bytes(adb("logcat", "-d", check=False))
        (OUT / "resumen.txt").write_text("\n".join(log), "utf-8")
        picture("final")
    draw(OUT)


if __name__ == "__main__":
    main()
