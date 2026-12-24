"""Impresora térmica de mentira para GitHub Actions (solo biblioteca estándar).

  impresora_falsa.py escuchar <puerto> <carpeta>   guarda cada trabajo en trabajo-NN.bin
  impresora_falsa.py dibujar <carpeta>             saca las imágenes (GS v 0) a PNG y revisa el corte
"""

import pathlib
import socket
import struct
import sys
import zlib

RASTER = b"\x1dv0\x00"
CUT = b"\x1dV\x42\x00"


def listen(port, folder):
    folder.mkdir(parents=True, exist_ok=True)
    server = socket.create_server(("127.0.0.1", port))
    n = 0
    while True:
        conn, _ = server.accept()
        data = b""
        with conn:
            while chunk := conn.recv(65536):
                if len(chunk) == 3 and chunk[:2] == b"\x10\x04":
                    conn.sendall(b"\x12")  # lista y con papel
                else:
                    data += chunk
        if data:
            n += 1
            (folder / f"trabajo-{n:02}.bin").write_bytes(data)


def png(width, rows):
    def part(kind, body):
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))

    # En PNG de 1 bit el 1 es blanco; en la térmica el 1 es negro.
    raw = b"".join(b"\0" + bytes(b ^ 0xFF for b in r) for r in rows)
    head = struct.pack(">IIBBBBB", width, len(rows), 1, 0, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + part(b"IHDR", head) + part(b"IDAT", zlib.compress(raw)) + part(b"IEND", b"")


def draw(folder):
    jobs = sorted(folder.glob("*.bin"))
    if not jobs:
        sys.exit("No llegó ningún trabajo")
    for job in jobs:
        data, at, bands = job.read_bytes(), 0, {}
        if not data.endswith(CUT):
            sys.exit(f"{job.name}: no termina en corte")
        while (at := data.find(RASTER, at)) >= 0:
            stride, height = struct.unpack("<HH", data[at + 4 : at + 8])
            body = data[at + 8 : at + 8 + stride * height]
            bands.setdefault(stride, []).extend(body[i : i + stride] for i in range(0, len(body), stride))
            at += 8 + len(body)
        for stride, rows in bands.items():
            job.with_name(f"{job.stem}-{stride * 8}.png").write_bytes(png(stride * 8, rows))
        sizes = {s * 8: len(r) for s, r in bands.items()}
        print(f"{job.name}: {len(data)} bytes, imágenes (ancho: alto) {sizes}, corta")


if __name__ == "__main__":
    if sys.argv[1] == "escuchar":
        listen(int(sys.argv[2]), pathlib.Path(sys.argv[3]))
    else:
        draw(pathlib.Path(sys.argv[2]))
