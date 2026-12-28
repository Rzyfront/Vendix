"""Hojas carta, media carta, A4 y horizontal: lo que sale por Vendix Print contra lo que
imprime Edge con la misma plantilla, página por página."""

import base64
import pathlib
import re

import pypdfium2

from comparar import browser, measure, pdf_rows

ROOT = pathlib.Path(__file__).parent.parent
SHEET_UTIL = ROOT.parent / "backend/src/domains/store/vendix-print/utils/print-sheet.util.ts"
ROWS = 70
# Nombre, tamaño de la página, márgenes y si debe ocupar tres o más páginas.
CASES = (
    ("carta", 215.9, 279.4, 18, ROWS),
    ("horizontal", 279.4, 215.9, 12, ROWS),
    ("media-carta", 215.9, 139.7, 8, 24),
    ("a4", 210, 297, 15, ROWS),
)


def pages_style():
    """El reparto en páginas que agrega el servidor, leído de su código."""
    source = SHEET_UTIL.read_text("utf-8").split("const PAGES_STYLE =")[1].split(";\n\n")[0]
    return "".join(re.findall(r"'([^']*)'", source))


def quote(sample, width, height, margin, rows):
    """La cotización de fábrica de Vendix con muchos renglones numerados."""
    logo = base64.b64encode((ROOT / "assets/logo-prueba.png").read_bytes()).decode()
    body = "".join(
        f"<tr><td>{i}</td><td>Artículo-{i}.<br><small>Detalle-{i}.</small></td><td>1</td><td>$1.000</td><td>$1.000</td></tr>"
        for i in range(1, rows + 1)
    )
    changes = (
        (r'src="https://s3[^"]*"', f'src="data:image/png;base64,{logo}"'),
        (r"size: 215\.9mm 279\.4mm;", f"size: {width}mm {height}mm;"),
        (r"margin: 18mm 18mm 18mm 18mm;", f"margin: {margin}mm {margin}mm {margin}mm {margin}mm;"),
        (r"179\.9mm", f"{width - 2 * margin:.1f}mm"),
        (r"(<tbody>)[\s\S]*?(</tbody>)", rf"\g<1>{body}\g<2>"),
        (r"</head>", f"{pages_style()}</head>"),
    )
    for old, new in changes:
        sample, count = re.subn(old, new, sample)
        assert count, f"la cotización de muestra ya no trae {old}"
    return sample


def whole(pdf, rows):
    """Cada renglón entero en una sola página, en orden, y el encabezado en todas."""
    texts = [page.get_textpage().get_text_bounded().replace("\x02", "-") for page in pypdfium2.PdfDocument(pdf)]
    where = []
    for i in range(1, rows + 1):
        at = [[n for n, text in enumerate(texts) if f"{word}-{i}." in text] for word in ("Artículo", "Detalle")]
        assert at[0] == at[1] and len(at[0]) == 1, f"el renglón {i} quedó partido o repetido: páginas {at}"
        where.append(at[0][0])
    assert where == sorted(where), "los renglones salieron en desorden"
    for n in sorted(set(where)):
        assert "UNITARIO" in texts[n].upper(), f"la página {n + 1} no trae el encabezado de la tabla"
    return len(texts)


def compare_sheets(sample, folder, through):
    """`through(html, page)` devuelve el PDF que sacó el controlador."""
    say = []
    for name, width, height, margin, rows in CASES:
        case = folder / name
        case.mkdir(parents=True, exist_ok=True)
        html = quote(sample, width, height, margin, rows)
        reference = browser(html, case)
        count = whole(reference, rows)
        assert name != "carta" or count >= 3, f"la cotización debía ocupar tres páginas, ocupó {count}"
        sides = dict.fromkeys(("top", "right", "bottom", "left"), margin)
        got = through(html, {"width_mm": width, "height_mm": height, "margins": sides})
        (case / "vendix-print.pdf").write_bytes(got)

        size = tuple(round(v / 72 * 25.4) for v in pypdfium2.PdfDocument(got)[0].get_size())
        ours, theirs = pdf_rows(got), pdf_rows(reference)
        assert len(ours) == len(theirs) == count, f"{name}: {len(ours)} páginas y en el navegador {len(theirs)}"
        # Solo en un papel distinto al de la plantilla cambian los bordes.
        same_paper = abs(size[0] - width) <= 2 and abs(size[1] - height) <= 2
        assert same_paper or name == "media-carta", f"{name}: salió en papel de {size} mm"
        for n, (mine, edge) in enumerate(zip(ours, theirs), 1):
            a, b = measure(mine, 8), measure(edge, 8)
            detail = f"{name}, página {n}: de {a[0]:.1f} a {a[1]:.1f} mm; en el navegador, de {b[0]:.1f} a {b[1]:.1f}"
            assert abs((a[1] - a[0]) - (b[1] - b[0])) < 0.8 and abs(a[2] - b[2]) < 1.5, f"otro tamaño: {detail}"
            assert not same_paper or abs(a[0] - b[0]) < 0.8, f"otro margen: {detail}"
            far = [y for y in b[3] if min(abs(y - z) for z in a[3]) > 1.0]
            assert len(far) <= max(1, len(b[3]) // 20), f"renglones corridos en {far}: {detail}"
        say.append(f"Hoja {name}: {count} páginas iguales a las del navegador, en papel de {size[0]} × {size[1]} mm")
    return say
