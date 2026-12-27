"""Impresora de rollo de mentira: usa un controlador de Windows que solo conoce sus
propios papeles y le deja puesto uno de rollo largo (80 x 297), como el de Epson.
Acepta el pedido de otra medida y sigue con la suya, sin avisar.
"""

import ctypes
import struct
from ctypes import wintypes

DM_OUT, DM_IN = 2, 8
DC_PAPERS, DC_PAPERNAMES = 2, 16
FORM = "Rollo de prueba {} x {} mm"


class FormInfo(ctypes.Structure):
    _fields_ = [
        ("Flags", wintypes.DWORD),
        ("pName", wintypes.LPWSTR),
        ("Size", wintypes.LONG * 2),
        ("Area", wintypes.LONG * 4),
    ]


class Defaults(ctypes.Structure):
    _fields_ = [("pDatatype", wintypes.LPWSTR), ("pDevMode", ctypes.c_void_p), ("DesiredAccess", wintypes.DWORD)]


def papers(spool, name):
    count = spool.DeviceCapabilitiesW(name, None, DC_PAPERS, None, None)
    ids = (ctypes.c_uint16 * count)()
    names = ctypes.create_unicode_buffer(64 * count)
    spool.DeviceCapabilitiesW(name, None, DC_PAPERS, ids, None)
    spool.DeviceCapabilitiesW(name, None, DC_PAPERNAMES, names, None)
    return {names[64 * i : 64 * (i + 1)].split("\0")[0]: ids[i] for i in range(count)}


def set_roll(name, width, height):
    """Deja `width` x `height` milímetros como papel de siempre de esa impresora."""
    spool = ctypes.WinDLL("winspool.drv", use_last_error=True)

    def check(ok, step):
        if not ok:
            raise AssertionError(f"{name}: {step}: {ctypes.WinError(ctypes.get_last_error())}")

    handle = wintypes.HANDLE()
    check(spool.OpenPrinterW(name, ctypes.byref(handle), ctypes.byref(Defaults(None, None, 0xF000C))), "abrir")
    form = FORM.format(width, height)
    size = (width * 1000, height * 1000)
    # Si ya existe sirve igual.
    spool.AddFormW(handle, 1, ctypes.byref(FormInfo(0, form, size, (0, 0, *size))))
    known = papers(spool, name)
    if form not in known:
        raise AssertionError(f"{name}: el controlador no muestra {form}: {sorted(known)}")

    room = spool.DocumentPropertiesW(None, handle, name, None, None, 0)
    mode, merged = ctypes.create_string_buffer(room * 2), ctypes.create_string_buffer(room * 2)
    check(spool.DocumentPropertiesW(None, handle, name, mode, None, DM_OUT) == 1, "leer")
    fields = struct.unpack_from("<I", mode, 72)[0]
    struct.pack_into("<I", mode, 72, (fields | 0x2 | 0x10000) & ~0xC)
    struct.pack_into("<H", mode, 78, known[form])
    struct.pack_into("<64s", mode, 102, form.encode("utf-16-le")[:62])
    check(spool.DocumentPropertiesW(None, handle, name, merged, mode, DM_OUT | DM_IN) == 1, "elegir")
    # 8: lo de todos los usuarios; 9: lo de este.
    for level in (8, 9):
        info = ctypes.c_void_p(ctypes.addressof(merged))
        check(spool.SetPrinterW(handle, level, ctypes.byref(info), 0), f"guardar {level}")
    spool.ClosePrinter(handle)
