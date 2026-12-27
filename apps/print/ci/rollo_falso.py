"""Impresora de rollo de mentira: «Microsoft Print To PDF» con un papel angosto puesto.
Hace lo mismo que el controlador de la Epson: acepta el pedido de otra medida y sigue con
su propio papel, sin avisar.
"""

import ctypes
import re
import struct
import zlib
from ctypes import wintypes

DM_OUT, DM_IN = 2, 8
DC_PAPERS, DC_PAPERNAMES = 2, 16
# Los papeles de ese controlador que la app toma como rollo de 80 y de 58 mm.
ROLL_80, ROLL_58 = "North America 3x 5", "Business Card 55x 91mm"


class Defaults(ctypes.Structure):
    _fields_ = [("pDatatype", wintypes.LPWSTR), ("pDevMode", ctypes.c_void_p), ("DesiredAccess", wintypes.DWORD)]


def set_paper(name, paper):
    """Deja ese papel como el de siempre de la impresora."""
    spool = ctypes.WinDLL("winspool.drv", use_last_error=True)

    def check(ok, step):
        if not ok:
            raise AssertionError(f"{name}: {step}: {ctypes.WinError(ctypes.get_last_error())}")

    count = spool.DeviceCapabilitiesW(name, None, DC_PAPERS, None, None)
    ids = (ctypes.c_uint16 * count)()
    names = ctypes.create_unicode_buffer(64 * count)
    spool.DeviceCapabilitiesW(name, None, DC_PAPERS, ids, None)
    spool.DeviceCapabilitiesW(name, None, DC_PAPERNAMES, names, None)
    known = {names[64 * i : 64 * (i + 1)].split("\0")[0].strip(): ids[i] for i in range(count)}

    handle = wintypes.HANDLE()
    check(spool.OpenPrinterW(name, ctypes.byref(handle), ctypes.byref(Defaults(None, None, 0xF000C))), "abrir")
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
