/**
 * QUI-1200 (P2, S2, D11) · Golden rule for the pdfkit PDFs: an invoice, credit
 * note or dispatch note of a store that does not use images nor `logo.sizing`
 * is drawn with EXACTLY the same pdfkit calls as before QUI-1200.
 *
 * Characterization spec. It records every drawing call that reaches the
 * pdfkit document (`image`, `text`, `rect`, `opacity`, `fillColor`, …) with
 * its arguments and compares the sequence with the JSON fixtures under
 * `__fixtures__/pdf-draw-parity`, generated with the builders as they were
 * BEFORE QUI-1200 touched them. Buffers are recorded by name (logo, QR) and
 * the "generated on <date>" stamp is masked, so the record is deterministic.
 *
 * Regenerate ONLY on purpose (never to hide a difference):
 *   PRINT_PARITY_UPDATE=1 npx jest --runInBand -c jest.isolated.config.js src/domains/store/invoicing/services/__tests__/invoice-pdf-logo-parity.spec.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import { PDFDocument } from '@common/pdf/pdfkit';
import { InvoicePdfBuilder, InvoicePdfData } from '../invoice-pdf.builder';
import {
  DispatchNotePdfBuilder,
  DispatchNotePdfData,
} from '../../../dispatch-notes/pdf/dispatch-note-pdf.builder';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports -- sharp types are ESM-only, CJS runtime exports the function

const FIXTURES_DIR = path.join(__dirname, '__fixtures__', 'pdf-draw-parity');
const UPDATE = process.env.PRINT_PARITY_UPDATE === '1';

const RECORDED = [
  'image',
  'text',
  'rect',
  'roundedRect',
  'moveTo',
  'lineTo',
  'fill',
  'stroke',
  'fillAndStroke',
  'opacity',
  'fillOpacity',
  'strokeOpacity',
  'fillColor',
  'strokeColor',
  'font',
  'fontSize',
  'lineWidth',
  'addPage',
  'switchToPage',
  'save',
  'restore',
] as const;

const TIMESTAMP = /\d{1,2}\/\d{1,2}\/\d{4},?\s*\d{1,2}:\d{2}(:\d{2})?(\s*[ap]\.?\s*m\.?)?/gi;

type Named = Map<Buffer, string>;

function serialize(value: unknown, named: Named): unknown {
  if (Buffer.isBuffer(value)) return `<buffer:${named.get(value) ?? 'unknown'}>`;
  if (typeof value === 'number') return Math.round(value * 1000) / 1000;
  if (typeof value === 'string') return /enerado/.test(value) ? value.replace(TIMESTAMP, '<timestamp>') : value;
  if (Array.isArray(value)) return value.map((v) => serialize(v, named));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialize(v, named)]));
  }
  return value;
}

async function recordCalls(named: Named, draw: () => Promise<Buffer>): Promise<unknown[]> {
  const calls: unknown[] = [];
  const proto = (PDFDocument as unknown as { prototype: Record<string, (...args: unknown[]) => unknown> }).prototype;
  const spies = RECORDED.map((method) => {
    const original = proto[method];
    return jest.spyOn(proto, method).mockImplementation(function (this: unknown, ...args: unknown[]) {
      calls.push([method, ...args.map((a) => serialize(a, named))]);
      return original.apply(this, args);
    });
  });
  try {
    await draw();
  } finally {
    spies.forEach((s) => s.mockRestore());
  }
  return calls;
}

function compare(name: string, calls: unknown[]): void {
  const fixture = path.join(FIXTURES_DIR, `${name}.json`);
  const json = `${JSON.stringify(calls, null, 1)}\n`;
  if (UPDATE) {
    fs.mkdirSync(FIXTURES_DIR, { recursive: true });
    fs.writeFileSync(fixture, json, 'utf8');
  }
  expect(fs.existsSync(fixture)).toBe(true);
  expect(json).toBe(fs.readFileSync(fixture, 'utf8'));
}

describe('pdfkit draw parity before/after QUI-1200 (P2)', () => {
  let logo: Buffer;
  let qr: Buffer;
  let named: Named;

  beforeAll(async () => {
    // Wide logo (2:1) so a change of `fit`/width semantics shows up.
    logo = await sharp({ create: { width: 300, height: 150, channels: 3, background: '#1d4ed8' } })
      .png()
      .toBuffer();
    qr = await sharp({ create: { width: 120, height: 120, channels: 3, background: '#000000' } })
      .png()
      .toBuffer();
    named = new Map([
      [logo, 'logo'],
      [qr, 'qr'],
    ]);
  });

  function invoice(overrides: Partial<InvoicePdfData>): InvoicePdfData {
    return {
      company_name: 'Tienda de ejemplo S.A.S.',
      company_trade_name: 'Tienda de ejemplo',
      company_nit: '900123456-7',
      company_address: 'Calle 1 # 2-3, Bogotá',
      company_phone: '+57 1 555 5555',
      company_email: 'info@tienda.test',
      company_logo_buffer: logo,
      company_fiscal_qualities: 'Responsable de IVA',
      resolution_number: '18760000001',
      resolution_date: '2026-01-01',
      resolution_prefix: 'SETP',
      resolution_range_from: 1,
      resolution_range_to: 5000,
      resolution_valid_from: '2026-01-01',
      resolution_valid_to: '2027-01-01',
      customer_name: 'Cliente de prueba',
      customer_tax_id: '800214345',
      customer_document_type: 'NIT',
      customer_verification_digit: '7',
      customer_address: 'Carrera 7 # 8-9',
      customer_email: 'cliente@test.test',
      invoice_number: 'SETP-990',
      invoice_type: 'sales_invoice',
      issue_date: '01/12/2026',
      issue_time: '10:30:00-05:00',
      due_date: '31/12/2026',
      currency: 'COP',
      items: [
        { description: 'Producto A', quantity: 2, unit_price: 50000, discount_amount: 0, tax_amount: 19000, total_amount: 119000, tax_label: 'IVA 19%' },
        { description: 'Servicio B', quantity: 1, unit_price: 30000, discount_amount: 3000, tax_amount: 0, total_amount: 27000 },
      ],
      taxes: [{ tax_name: 'IVA', tax_rate: 19, taxable_amount: 100000, tax_amount: 19000 }],
      subtotal_amount: 130000,
      discount_amount: 3000,
      tax_amount: 19000,
      withholding_amount: 0,
      total_amount: 146000,
      cufe: 'a'.repeat(96),
      qr_code: 'https://catalogo-vpfe.dian.gov.co/document/searchqr?documentkey=aaa',
      qr_code_buffer: qr,
      payment_form: 'Contado',
      payment_method: 'Efectivo',
      tz: 'America/Bogota',
      ...overrides,
    } as InvoicePdfData;
  }

  it.each(['letter', 'a4', 'half_letter', 'thermal_80', 'thermal_58'] as const)(
    'invoice on %s draws the same calls',
    async (format) => {
      const calls = await recordCalls(named, () => InvoicePdfBuilder.generate(invoice({ format })));
      expect(calls.some((c) => (c as unknown[])[0] === 'image' && (c as unknown[])[1] === '<buffer:logo>')).toBe(true);
      compare(`invoice-${format}`, calls);
    },
  );

  it('credit note on letter draws the same calls', async () => {
    const calls = await recordCalls(named, () =>
      InvoicePdfBuilder.generate(invoice({ format: 'letter', invoice_type: 'credit_note', invoice_number: 'NC-12' })),
    );
    compare('credit-note-letter', calls);
  });

  it('invoice without logo draws the same calls', async () => {
    const calls = await recordCalls(named, () =>
      InvoicePdfBuilder.generate(invoice({ format: 'letter', company_logo_buffer: undefined })),
    );
    expect(calls.some((c) => (c as unknown[])[0] === 'image' && (c as unknown[])[1] === '<buffer:logo>')).toBe(false);
    compare('invoice-letter-without-logo', calls);
  });

  it('dispatch note draws the same calls', async () => {
    const data: DispatchNotePdfData = {
      dispatch_number: 'REM-0042',
      status: 'confirmed',
      issue_date: '01/12/2026',
      company_name: 'Tienda de ejemplo S.A.S.',
      company_nit: '900123456-7',
      company_address: 'Calle 1 # 2-3, Bogotá',
      company_phone: '+57 1 555 5555',
      company_email: 'info@tienda.test',
      company_logo_buffer: logo,
      origin_location_name: 'Bodega principal',
      origin_address: 'Calle 10 # 20-30',
      customer_name: 'Cliente de prueba',
      customer_tax_id: '800214345-7',
      delivery_address: 'Carrera 7 # 8-9',
      items: [
        { product_name: 'Producto A', variant_sku: 'SKU-1', ordered_quantity: 3, dispatched_quantity: 2, unit_price: 50000, total_price: 100000 },
      ],
      subtotal_amount: 100000,
      discount_amount: 0,
      tax_amount: 19000,
      prints_vat_breakdown: true,
      shipping_cost: 0,
      grand_total: 119000,
      notes: 'Entregar en portería',
    };
    const calls = await recordCalls(named, () => DispatchNotePdfBuilder.generate(data));
    expect(calls.some((c) => (c as unknown[])[0] === 'image' && (c as unknown[])[1] === '<buffer:logo>')).toBe(true);
    compare('dispatch-note-letter', calls);
  });
});
