"""El mismo tiquete impreso desde el navegador y por Vendix Print, medido punto a punto.

La referencia es Edge con la hoja tal como la arma Vendix, en un rollo de 80 mm:
lo que sale con el cuadro de imprimir. Contra ella se miden el envío directo a 203 dpi
(576 puntos) y a 180 dpi (512), y el envío por un controlador.
"""

import base64
import pathlib
import re
import shutil
import subprocess

import pypdfium2

from impresora_falsa import RASTER

ROOT = pathlib.Path(__file__).parent.parent
EDGE = pathlib.Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
PAPER = 80
# Puntos por milímetro y puntos del cabezal en papel de 80 mm.
HEADS = {203: (8, 576), 180: (180 / 25.4, 512)}
INK = bytes(1 if level < 120 else 0 for level in range(256))
BITS = [bytes(byte >> bit & 1 for bit in range(7, -1, -1)) for byte in range(256)]


def template(html):
    """La plantilla de una tienda que cambió letra, logo, columnas y mensajes, con el
    rótulo que Vendix pone por fuera de la hoja. Las barras del encabezado marcan los
    dos bordes: si se pierde un punto a un lado, se nota."""
    logo = base64.b64encode((ROOT / "assets/logo-prueba.png").read_bytes()).decode()
    changes = (
        (r'src="https://s3[^"]*"', f'src="data:image/png;base64,{logo}"'),
        (r"font-size: 8\.5pt;", "font-size: 9.5pt;"),
        (r"width: 28mm; height: auto;", "width: 24mm; height: auto;"),
        (r"max-height: 28mm;", "max-height: 24mm;"),
        (r"width: 50%; text-align: left;", "width: 46%; text-align: left;"),
        (r"width: 35%; text-align: right;", "width: 39%; text-align: right;"),
        (r"\$80\.000</td>", "$9.999.999</td>"),
        (r"Total sin propina:", "Total de la cuenta, sin propina:"),
        (r"</head>", "<style>.section-header{border-left:2px solid #000;border-right:2px solid #000}</style></head>"),
        (
            r"(<body[^>]*>)",
            r'\1<div style="border:1.5px dashed #000;text-align:center;font:bold 11px Arial;padding:6px;margin:0 0 8px;'
            r'box-sizing:border-box;max-width:100%">COPIA INFORMATIVA — NO ES FACTURA ELECTRÓNICA</div>',
        ),
    )
    for old, new in changes:
        html, count = re.subn(old, new, html)
        assert count, f"la muestra ya no trae {old}"
    return html


def browser(html, folder):
    """Lo que imprime el navegador en un rollo de 80 mm, largo para que quepa en una hoja."""
    source, out = folder / "navegador.html", folder / "navegador.pdf"
    # «80mm auto» no es una medida válida: el navegador usa el papel de la impresora.
    source.write_text(html.replace("size: 80mm auto;", f"size: {PAPER}mm 900mm;"), "utf-8")
    command = [EDGE, "--headless", "--disable-gpu", "--no-first-run", "--no-pdf-header-footer"]
    command += [f"--user-data-dir={folder / 'edge'}", f"--print-to-pdf={out}", source.as_uri()]
    subprocess.run(command, check=True, timeout=90)
    shutil.rmtree(folder / "edge", ignore_errors=True)
    return out.read_bytes()


def pdf_rows(data):
    """Los renglones de puntos de cada página, a 8 puntos por milímetro."""
    out = []
    for page in pypdfium2.PdfDocument(data):
        image = page.render(scale=8 * 25.4 / 72, grayscale=True)
        raw = bytes(image.buffer)
        out.append([raw[y * image.stride : y * image.stride + image.width].translate(INK) for y in range(image.height)])
    return out


def raw_rows(data):
    rows, at = [], 0
    while (at := data.find(RASTER, at)) >= 0:
        stride, count = data[at + 4] | data[at + 5] << 8, data[at + 6] | data[at + 7] << 8
        body = data[at + 8 : at + 8 + stride * count]
        rows += [b"".join(BITS[b] for b in body[i : i + stride]) for i in range(0, len(body), stride)]
        at += 8 + len(body)
    return rows


def measure(rows, per_mm, offset_mm=0.0):
    """Bordes izquierdo y derecho en el papel, alto con tinta y dónde empieza cada renglón, en mm."""
    inked = [y for y, row in enumerate(rows) if 1 in row]
    left = min(rows[y].index(1) for y in inked) / per_mm + offset_mm
    right = (max(rows[y].rindex(1) for y in inked) + 1) / per_mm + offset_mm
    # Un renglón nuevo es tinta después de al menos medio milímetro en blanco.
    starts = [y for i, y in enumerate(inked) if i == 0 or y - inked[i - 1] > per_mm / 2]
    first = inked[0]
    return left, right, (inked[-1] - first) / per_mm, [(y - first) / per_mm for y in starts]


def compare(html, folder, direct, driver):
    """`direct(html, dpi)` devuelve lo que llegó a la impresora; `driver(html)`, el PDF del controlador."""
    folder.mkdir(parents=True, exist_ok=True)
    html = template(html)
    pages = pdf_rows(browser(html, folder))
    assert len(pages) == 1, f"el navegador usó {len(pages)} hojas"
    left, right, tall, lines = measure(pages[0], 8)
    say = [f"Navegador: de {left:.1f} a {right:.1f} mm, {tall:.1f} mm de alto, {len(lines)} bloques"]
    assert abs(right - left - 72) < 0.5, say

    for dpi, (per_mm, dots) in HEADS.items():
        data = direct(html, dpi)
        (folder / f"directo-{dpi}.bin").write_bytes(data)
        rows = raw_rows(data)
        assert {len(r) for r in rows} == {dots}, f"{dpi} dpi: mandó {len(rows[0])} puntos y caben {dots}"
        got = measure(rows, per_mm, (PAPER - dots / per_mm) / 2)
        say.append(f"Directo a {dpi} dpi, {dots} puntos: de {got[0]:.1f} a {got[1]:.1f} mm, {got[2]:.1f} mm de alto")
        assert abs(got[0] - left) < 0.4 and abs(got[1] - right) < 0.4, f"otro ancho que el navegador: {say}"
        assert abs(got[2] - tall) < 1.0, f"otro alto que el navegador: {say}"
        # Cada bloque del navegador empieza a la misma altura: misma letra y mismos cortes de renglón.
        far = [y for y in lines if min(abs(y - z) for z in got[3]) > 0.8]
        assert len(far) <= len(lines) // 20, f"{dpi} dpi: bloques corridos en {far}: {say}"

    # El papel de ese controlador es otro: mide lo mismo de ancho, repartido en sus páginas.
    pages = pdf_rows(driver(html))
    sides = [measure(p, 8)[:2] for p in pages if any(1 in r for r in p)]
    width = max(s[1] for s in sides) - min(s[0] for s in sides)
    say.append(f"Con controlador: {width:.1f} mm de ancho")
    assert abs(width - (right - left)) < 0.4, f"otro ancho que el navegador: {say}"
    return say
