import { pdfText } from '../../../documents/templates/pdf-text.testutil';
import { renderHtmlToPdf } from '../html-to-pdf';

const ROLL = {
  width_mm: 80,
  is_roll: true,
  margins_mm: { top: 1.5, right: 4, bottom: 1.5, left: 4 },
};

const HTML = `<!DOCTYPE html><html><head><style>
  body { font-size: 8.5pt; }
  .store-name { font-size: 12pt; font-weight: bold; text-align: center; }
  .hidden { display: none; }
  @media print { .store-name { display: none; } }
</style></head><body>
  <div class="print-container">
    <h1 class="store-name">Mi Tienda</h1>
    <div class="hidden">NO SE DEBE VER</div>
    <table><thead><tr><th style="width: 70%">Descripción</th><th style="width: 30%; text-align: right">Total</th></tr></thead>
    <tbody><tr><td>Camiseta<br><small>Talla M</small></td><td style="text-align: right">$80.000</td></tr></tbody></table>
    <div>Gracias &amp; hasta pronto</div>
  </div>
  <script>window.parent.postMessage('click-bridge', '*')</script>
</body></html>`;

describe('renderHtmlToPdf (QUI-1199 r1 H6)', () => {
  it('returns a real PDF with the text of the composed HTML', async () => {
    const pdf = await renderHtmlToPdf(HTML, ROLL);
    const text = pdfText(pdf);

    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(text).toContain('Mi Tienda');
    expect(text).toContain('Camiseta');
    expect(text).toContain('Talla M');
    expect(text).toContain('$80.000');
    expect(text).toContain('Gracias & hasta pronto');
  });

  it('leaves out hidden blocks and the click-bridge script', async () => {
    const text = pdfText(await renderHtmlToPdf(HTML, ROLL));

    expect(text).not.toContain('NO SE DEBE VER');
    expect(text).not.toContain('click-bridge');
  });

  it('gives a roll the height of its content and a sheet its paper height', async () => {
    const short = await renderHtmlToPdf('<body><div>uno</div></body>', ROLL);
    const long = await renderHtmlToPdf(`<body>${'<div>linea</div>'.repeat(60)}</body>`, ROLL);
    const mediaHeight = (pdf: Buffer) => Number(/\/MediaBox \[0 0 [\d.]+ ([\d.]+)\]/.exec(pdf.toString('latin1'))?.[1]);

    expect(mediaHeight(long)).toBeGreaterThan(mediaHeight(short));
    expect(mediaHeight(short)).toBeLessThan(200);

    const sheet = await renderHtmlToPdf('<body><div>uno</div></body>', {
      width_mm: 216,
      height_mm: 279.4,
      is_roll: false,
      margins_mm: { top: 10, right: 10, bottom: 10, left: 10 },
    });
    expect(mediaHeight(sheet)).toBeCloseTo(279.4 * (72 / 25.4), 0);
  });

  it('paginates a sheet whose content does not fit one page', async () => {
    const pdf = await renderHtmlToPdf(`<body>${'<div>fila</div>'.repeat(200)}</body>`, {
      width_mm: 216,
      height_mm: 279.4,
      is_roll: false,
      margins_mm: { top: 10, right: 10, bottom: 10, left: 10 },
    });

    expect((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length).toBeGreaterThan(1);
  });

  describe('flex rows and images (r1 H6 parity)', () => {
    const SHEET = {
      width_mm: 216,
      height_mm: 279.4,
      is_roll: false,
      margins_mm: { top: 10, right: 10, bottom: 10, left: 10 },
    };
    // 1x1 PNG.
    const PNG =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    /** Every drawn string with its x/y (PDF space: y grows upwards), from the uncompressed stream. */
    function placed(pdf: Buffer): Array<{ text: string; x: number; y: number }> {
      const out: Array<{ text: string; x: number; y: number }> = [];
      const raw = pdf.toString('latin1');
      for (const m of raw.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) Tm[\s\S]*?\[([^\]]*)\] TJ/g)) {
        const text = [...m[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join('');
        out.push({ text, x: Number(m[1]), y: Number(m[2]) });
      }
      return out;
    }
    const find = (items: ReturnType<typeof placed>, text: string) => {
      const hit = items.find((i) => i.text.includes(text));
      if (!hit) throw new Error(`"${text}" was not drawn: ${JSON.stringify(items.map((i) => i.text))}`);
      return hit;
    };

    it('keeps a header row with a logo and the store data on one line', async () => {
      const html = `<body><div style="display: flex; align-items: flex-start; gap: 16px;">
        <div class="store-logo"><img src="data:image/png;base64,${PNG}" style="max-height: 40px; max-width: 40px" /></div>
        <div style="flex: 1 1 auto; min-width: 0">
          <div>Mi Tienda SAS</div><div>NIT 900</div>
        </div></div></body>`;
      const pdf = await renderHtmlToPdf(html, SHEET, { compress: false });
      const items = placed(pdf);
      const name = find(items, 'Mi Tienda SAS');

      // Beside the logo (not under it), at the top of the row.
      expect(name.x).toBeGreaterThan(10 * (72 / 25.4) + 10);
      expect(name.y).toBeGreaterThan(792 - 10 * (72 / 25.4) - 40);
      expect(pdf.toString('latin1')).toContain('/Subtype /Image');
    });

    it('splits a row by width and pushes the items apart with space-between', async () => {
      const html = `<body><div style="display: flex; justify-content: space-between;">
        <div style="width: 45%">Entregado por</div><div style="width: 45%">Recibido por</div></div></body>`;
      const items = placed(await renderHtmlToPdf(html, SHEET, { compress: false }));
      const left = find(items, 'Entregado');
      const right = find(items, 'Recibido');

      expect(right.x).toBeGreaterThan(left.x + 150);
      expect(right.y).toBeCloseTo(left.y, 0);
    });

    it('shares the width of flex-grow items equally and stacks a column', async () => {
      const row = await renderHtmlToPdf(
        '<body><div style="display:flex; gap: 12px"><div style="flex: 1 1 0">Emisor</div><div style="flex: 1 1 0">Cliente</div><div style="flex: 1 1 0">Documento</div></div></body>',
        SHEET,
        { compress: false },
      );
      const items = placed(row);
      const [a, b, c] = ['Emisor', 'Cliente', 'Documento'].map((t) => find(items, t));
      expect(b.x - a.x).toBeCloseTo(c.x - b.x, 0);
      expect(a.y).toBeCloseTo(c.y, 0);

      const column = placed(
        await renderHtmlToPdf(
          '<body><div style="display:flex; flex-direction: column"><div>Emisor</div><div>Cliente</div></div></body>',
          SHEET,
          { compress: false },
        ),
      );
      expect(find(column, 'Cliente').y).toBeLessThan(find(column, 'Emisor').y);
      expect(find(column, 'Cliente').x).toBeCloseTo(find(column, 'Emisor').x, 0);
    });
  });
});
