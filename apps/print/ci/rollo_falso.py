"""Impresoras de rollo de mentira, con controladores que hacen lo mismo que el de la Epson:
aceptan el pedido de otra medida y siguen con su propio papel, sin avisar.

- «Microsoft Print To PDF» con un papel angosto: deja ver dónde empieza la hoja.
- «Generic / Text Only» con rollos de largo fijo: deja pasar los datos directos, como los
  controladores de tickets.
"""

import ctypes
import pathlib
import re
import struct
import subprocess
import zlib
from ctypes import wintypes

DM_OUT, DM_IN = 2, 8
DC_PAPERS, DC_PAPERNAMES = 2, 16
# Papel de «Microsoft Print To PDF» que la app toma como rollo de 80 mm: 76 x 127.
NARROW = "North America 3x 5"
# Los de «Generic / Text Only», como los de un controlador de tickets.
ROLL_80, ROLL_58 = "Rollo 80 x 297 mm", "Rollo 58 x 297 mm"
ROLLS = [(ROLL_80, 80, 297), (ROLL_58, 58, 297)]


class Defaults(ctypes.Structure):
    _fields_ = [("pDatatype", wintypes.LPWSTR), ("pDevMode", ctypes.c_void_p), ("DesiredAccess", wintypes.DWORD)]


def only_long_rolls():
    """Cambia el papel a la medida de «Generic / Text Only» por dos rollos de largo fijo.
    Ese controlador ya debe estar instalado y sin usar.
    Cambia un archivo de Windows: solo para la máquina de Actions, que se bota al terminar."""
    gpd = pathlib.Path(r"C:\Windows\System32\spool\drivers\x64\3\TTY.GPD")
    subprocess.run(["net", "stop", "spooler", "/y"], check=True, capture_output=True)
    try:
        gpd.write_text(fixed_papers(gpd.read_text("latin-1")), "latin-1")
        gpd.with_suffix(".BUD").unlink(missing_ok=True)  # la copia ya leída
    finally:
        subprocess.run(["net", "start", "spooler"], check=True, capture_output=True)


def fixed_papers(gpd):
    """El archivo que describe la impresora, con `ROLLS` en vez del papel a la medida."""
    start = gpd.index("*Option: CUSTOMSIZE")
    depth, at = 0, gpd.index("{", start)
    while True:
        depth += {"{": 1, "}": -1}.get(gpd[at], 0)
        at += 1
        if depth == 0:
            break
    options = ""
    for i, (name, *size) in enumerate(ROLLS):
        width, length = (round(mm / 25.4 * 600) for mm in size)
        options += f"""*Option: ROLLO{i}
    {{
        *Name: "{name}"
        *PageDimensions: PAIR({width}, {length})
        *PrintableArea: PAIR({width}, {length})
        *PrintableOrigin: PAIR(0, 0)
        *Command: CmdSelect
        {{
            *Order: DOC_SETUP.2
            *CallbackID: 3
        }}
    }}
    """
    # Al no conocer la medida vuelve al primer rollo, como la Epson a su 80 x 297.
    before = gpd[:start].replace("*DefaultOption: LETTER", "*DefaultOption: ROLLO0")
    return before + options + gpd[at:]


def set_paper(name, paper):
    """Deja ese papel como el de siempre de la impresora."""
    spool = ctypes.WinDLL("winspool.drv", use_last_error=True)

    def check(ok, step):
        if not ok:
            raise AssertionError(f"{name}: {step}: {ctypes.WinError(ctypes.get_last_error())}")

    handle = wintypes.HANDLE()
    check(spool.OpenPrinterW(name, ctypes.byref(handle), ctypes.byref(Defaults(None, None, 0xF000C))), "abrir")
    count = spool.DeviceCapabilitiesW(name, None, DC_PAPERS, None, None)
    ids = (ctypes.c_uint16 * count)()
    names = ctypes.create_unicode_buffer(64 * count)
    spool.DeviceCapabilitiesW(name, None, DC_PAPERS, ids, None)
    spool.DeviceCapabilitiesW(name, None, DC_PAPERNAMES, names, None)
    known = {names[64 * i : 64 * (i + 1)].split("\0")[0].strip(): ids[i] for i in range(count)}

    room = spool.DocumentPropertiesW(None, handle, name, None, None, 0)
    mode, merged = ctypes.create_string_buffer(room * 2), ctypes.create_string_buffer(room * 2)
    check(spool.DocumentPropertiesW(None, handle, name, mode, None, DM_OUT) == 1, "leer")
    # dmFields: solo el papel por su número, sin nombre ni medidas sueltas.
    fields = struct.unpack_from("<I", mode, 72)[0]
    struct.pack_into("<I", mode, 72, (fields | 0x2) & ~0x1000C)
    struct.pack_into("<H", mode, 78, known[paper])
    check(spool.DocumentPropertiesW(None, handle, name, merged, mode, DM_OUT | DM_IN) == 1, "elegir")
    # 8: lo de todos los usuarios; 9: lo de este.
    for level in (8, 9):
        info = ctypes.c_void_p(ctypes.addressof(merged))
        check(spool.SetPrinterW(handle, level, ctypes.byref(info), 0), f"guardar {level}")
    spool.ClosePrinter(handle)


def read_pdf(data):
    """Medida del papel, páginas y a cuántos milímetros de arriba empieza el primer renglón."""
    box = re.search(rb"/MediaBox\s*\[\s*\S+\s+\S+\s+(\S+)\s+(\S+)", data)
    size = tuple(round(float(v) / 72 * 25.4) for v in box.groups())
    pages = len(re.findall(rb"/Type\s*/Page\b", data))
    tops = []
    for start in re.finditer(rb"stream\r?\n", data):
        try:
            text = zlib.decompressobj().decompress(data[start.end() :])
        except zlib.error:
            continue
        moves = re.findall(rb"\n1\.0+ 0\.0+ 0\.0+ 1\.0+ \S+ (\S+) cm", text)
        if moves:
            tops.append(min(map(float, moves)) / 96 * 25.4)
            break  # la primera página
    return size, pages, tops[0]
