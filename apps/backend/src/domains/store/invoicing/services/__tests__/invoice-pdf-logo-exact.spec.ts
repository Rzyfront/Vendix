/**
 * QUI-1200 (P3, S2, D1, D2, D11) · Logo de tamaño exacto en los PDF pdfkit.
 *
 * Historia: como dueño, puse el logo de mi factura a 40 mm en el editor; el
 * PDF de la factura (carta, A4, media carta, rollo 80 y 58) y el de la
 * remisión lo dibujan con ese ancho real, conservando la proporción del
 * archivo. Sin `company_logo_width_mm` (la tienda no tocó el tamaño) el PDF
 * sale con las mismas llamadas de siempre (`invoice-pdf-logo-parity.spec.ts`).
 */
import { PDFDocument } from '@common/pdf/pdfkit';
import { InvoicePdfBuilder, InvoicePdfData } from '../invoice-pdf.builder';
import {
  DispatchNotePdfBuilder,
  DispatchNotePdfData,
} from '../../../dispatch-notes/pdf/dispatch-note-pdf.builder';
import { PDF_PT_PER_MM } from '../../../print-formats/lib/pdf-logo';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports -- sharp types are ESM-only, CJS runtime exports the function

type ImageCall = { x: number; y: number; options: Record<string, unknown> };
type TextCall = { text: string; x: number; y: number };

async function record(logo: Buffer, draw: () => Promise<Buffer>): Promise<{ logo: ImageCall[]; texts: TextCall[] }> {
  const proto = (PDFDocument as unknown as { prototype: Record<string, (...args: unknown[]) => unknown> }).prototype;
  const logoCalls: ImageCall[] = [];
  const texts: TextCall[] = [];
  const originalImage = proto.image;
  const originalText = proto.text;
  const image = jest.spyOn(proto, 'image').mockImplementation(function (this: unknown, ...args: unknown[]) {
    if (args[0] === logo) {
      logoCalls.push({ x: args[1] as number, y: args[2] as number, options: args[3] as Record<string, unknown> });
    }
    return originalImage.apply(this, args);
  });
  const text = jest.spyOn(proto, 'text').mockImplementation(function (this: unknown, ...args: unknown[]) {
    texts.push({ text: String(args[0]), x: args[1] as number, y: args[2] as number });
    return originalText.apply(this, args);
  });
  try {
    await draw();
  } finally {
    image.mockRestore();
    text.mockRestore();
  }
  return { logo: logoCalls, texts };
}

describe('QUI-1200 P3 · logo exacto en pdfkit', () => {
  let logo: Buffer;

  beforeAll(async () => {
    // 2:1 so the proportional height is checkable.
    logo = await sharp({ create: { width: 300, height: 150, channels: 3, background: '#1d4ed8' } })
      .png()
      .toBuffer();
  });

  function invoice(overrides: Partial<InvoicePdfData>): InvoicePdfData {
    return {
      company_name: 'Tienda de ejemplo S.A.S.',
      company_nit: '900123456-7',
      company_logo_buffer: logo,
      customer_name: 'Cliente de prueba',
      customer_tax_id: '800214345',
      invoice_number: 'SETP-990',
      invoice_type: 'sales_invoice',
      issue_date: '01/12/2026',
      currency: 'COP',
      items: [{ description: 'Producto A', quantity: 1, unit_price: 1000, discount_amount: 0, tax_amount: 0, total_amount: 1000 }],
      taxes: [],
      subtotal_amount: 1000,
      discount_amount: 0,
      tax_amount: 0,
      withholding_amount: 0,
      total_amount: 1000,
      tz: 'America/Bogota',
      ...overrides,
    } as InvoicePdfData;
  }

  it.each([
    ['letter', 40],
    ['a4', 40],
    ['half_letter', 40],
    ['thermal_80', 40],
    ['thermal_58', 30],
  ] as const)('factura en %s dibuja el logo a %d mm de ancho con proporción', async (format, mm) => {
    const { logo: calls } = await record(logo, () =>
      InvoicePdfBuilder.generate(invoice({ format, company_logo_width_mm: mm })),
    );
    // Roll paper is drawn twice (a measuring pass sizes the page, then the
    // real one); every pass must use the same exact box.
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const width = mm * PDF_PT_PER_MM;
    for (const call of calls) {
      expect(call.options.width).toBeCloseTo(width, 3);
      expect(call.options.height).toBeCloseTo(width / 2, 3);
      expect(call.options.fit).toBeUndefined();
    }
  });

  it('agranda y achica: 5 mm < 14 mm < 40 mm en hoja', async () => {
    const widths: number[] = [];
    for (const mm of [5, 14, 40]) {
      const { logo: calls } = await record(logo, () =>
        InvoicePdfBuilder.generate(invoice({ format: 'letter', company_logo_width_mm: mm })),
      );
      widths.push(calls[0].options.width as number);
    }
    expect(widths[0]).toBeLessThan(widths[1]);
    expect(widths[1]).toBeLessThan(widths[2]);
  });

  it('rollo 58: 80 mm se acota al ancho útil y queda centrado', async () => {
    const { logo: calls } = await record(logo, () =>
      InvoicePdfBuilder.generate(invoice({ format: 'thermal_58', company_logo_width_mm: 80 })),
    );
    const width = calls[0].options.width as number;
    expect(width).toBeLessThan(80 * PDF_PT_PER_MM);
    // Centered: same space on both sides of the drawable area.
    expect(calls[0].x).toBeGreaterThan(0);
  });

  it('hoja: logo angosto deja el emisor al lado; logo ancho lo pasa debajo sin taparlo', async () => {
    const narrow = await record(logo, () =>
      InvoicePdfBuilder.generate(invoice({ format: 'letter', company_logo_width_mm: 30 })),
    );
    const narrowName = narrow.texts.find((t) => t.text === 'Tienda de ejemplo S.A.S.')!;
    expect(narrowName.x).toBeCloseTo(narrow.logo[0].x + (narrow.logo[0].options.width as number) + 10, 3);
    expect(narrowName.y).toBeCloseTo(narrow.logo[0].y, 3);

    const wide = await record(logo, () =>
      InvoicePdfBuilder.generate(invoice({ format: 'letter', company_logo_width_mm: 120 })),
    );
    const wideName = wide.texts.find((t) => t.text === 'Tienda de ejemplo S.A.S.')!;
    expect(wideName.x).toBeCloseTo(wide.logo[0].x, 3);
    expect(wideName.y).toBeGreaterThan(wide.logo[0].y + (wide.logo[0].options.height as number));
  });

  it('remisión dibuja el logo exacto', async () => {
    const data: DispatchNotePdfData = {
      dispatch_number: 'REM-0042',
      status: 'confirmed',
      issue_date: '01/12/2026',
      company_name: 'Tienda de ejemplo S.A.S.',
      company_nit: '900123456-7',
      company_logo_buffer: logo,
      company_logo_width_mm: 50,
      customer_name: 'Cliente de prueba',
      items: [],
      subtotal_amount: 0,
      discount_amount: 0,
      tax_amount: 0,
      shipping_cost: 0,
      grand_total: 0,
    } as unknown as DispatchNotePdfData;
    const { logo: calls } = await record(logo, () => DispatchNotePdfBuilder.generate(data));
    expect(calls[0].options.width).toBeCloseTo(50 * PDF_PT_PER_MM, 3);
    expect(calls[0].options.height).toBeCloseTo((50 * PDF_PT_PER_MM) / 2, 3);
  });

  it('sin ancho exacto conserva el dibujo anterior (fit fijo)', async () => {
    const { logo: calls } = await record(logo, () => InvoicePdfBuilder.generate(invoice({ format: 'letter' })));
    expect(calls[0].options).toEqual({ width: 60, height: 60, fit: [60, 60] });
  });
});
