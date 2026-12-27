/**
 * QUI-1200 P8 (S5.4, D10, D11) · Imágenes, contramarca y logo exacto en los
 * PDF pdfkit (factura, nota crédito y remisión).
 *
 * Historia: como dueño de una tienda, puse una firma al pie de mi factura y
 * una contramarca con mi logo al 10 % en el centro; al descargar el PDF de la
 * factura veo la firma después de la verificación DIAN, la contramarca detrás
 * del contenido en cada página y el CUFE y el QR sobre fondo blanco, legibles.
 * Una tienda que no agregó imágenes descarga exactamente el PDF de siempre.
 */
import { PDFDocument } from '@common/pdf/pdfkit';
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../../prisma/seeds/print-templates.seed';
import { InvoicePdfBuilder, InvoicePdfData } from '../invoice-pdf.builder';
import { InvoicePdfService } from '../invoice-pdf.service';
import {
  DispatchNotePdfBuilder,
  DispatchNotePdfData,
} from '../../../dispatch-notes/pdf/dispatch-note-pdf.builder';
import { PDF_PT_PER_MM } from '../../../print-formats/lib/pdf-logo';
import {
  PdfPrintDesign,
  PdfPrintDesignResolver,
  PdfPrintImage,
  PdfPrintWatermark,
  attachPdfPrintDesignMedia,
  pdfPrintDesignMediaIds,
  planPdfPrintDesign,
  watermarkOrigin,
  withPdfPrintDesign,
} from '../../../print-formats/lib/pdf-print-design';
import { FISCAL_FORMATS } from '../../../print-formats/services/print-fiscal-validator.service';
import type { PrintFormatDefinition } from '../../../print-formats/interfaces/print-format.interface';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports -- sharp types are ESM-only, CJS runtime exports the function

type Call =
  | { op: 'doc' }
  | { op: 'page' }
  | { op: 'image'; src: unknown; x: number; y: number; options: Record<string, unknown> }
  | { op: 'text'; text: string }
  | { op: 'opacity'; value: number }
  | { op: 'rect'; x: number; y: number; w: number; h: number }
  | { op: 'fill'; color: unknown };

async function record(draw: () => Promise<Buffer>): Promise<{ calls: Call[]; pdf: Buffer }> {
  const proto = (PDFDocument as unknown as { prototype: Record<string, (...args: unknown[]) => unknown> }).prototype;
  const calls: Call[] = [];
  const spies: jest.SpyInstance[] = [];
  const spy = (name: string, toCall: (args: unknown[]) => Call) => {
    const original = proto[name];
    spies.push(
      jest.spyOn(proto, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
        // A scratch page that only measures a block (r2 H4) has no output
        // stream: what it draws never reaches the PDF, so it is not recorded.
        const emitter = this as { listenerCount?: (event: string) => number };
        if (emitter.listenerCount?.('data') !== 0) calls.push(toCall(args));
        return original.apply(this, args);
      }),
    );
  };
  // Every pass creates a document and listens to its `data` first.
  const originalOn = proto.on;
  spies.push(
    jest.spyOn(proto, 'on').mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (args[0] === 'data') calls.push({ op: 'doc' });
      return originalOn.apply(this, args);
    }),
  );
  spy('addPage', () => ({ op: 'page' }));
  spy('image', (a) => ({ op: 'image', src: a[0], x: a[1] as number, y: a[2] as number, options: (a[3] ?? {}) as Record<string, unknown> }));
  spy('text', (a) => ({ op: 'text', text: String(a[0]) }));
  spy('opacity', (a) => ({ op: 'opacity', value: a[0] as number }));
  spy('rect', (a) => ({ op: 'rect', x: a[0] as number, y: a[1] as number, w: a[2] as number, h: a[3] as number }));
  spy('fill', (a) => ({ op: 'fill', color: a[0] }));
  let pdf: Buffer;
  try {
    pdf = await draw();
  } finally {
    spies.forEach((s) => s.mockRestore());
  }
  return { calls, pdf: pdf! };
}

/**
 * Calls of the LAST pass, from its `doc` marker: roll paper renders twice
 * (measuring pass + real one) and a multi-page sheet too (QR band).
 */
function lastPass(calls: Call[]): Call[] {
  const starts = calls.flatMap((c, i) => (c.op === 'doc' ? [i] : []));
  return calls.slice(starts[starts.length - 1]);
}

const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page\b(?!s)/g) ?? []).length;

describe('QUI-1200 P8 · imágenes, contramarca y logo exacto en pdfkit', () => {
  let logo: Buffer;
  let signature: Buffer;
  let stamp: Buffer;
  let tall: Buffer;
  let qr: Buffer;

  beforeAll(async () => {
    logo = await sharp({ create: { width: 300, height: 150, channels: 3, background: '#1d4ed8' } }).png().toBuffer();
    // 4:1, transparent PNG like a scanned signature.
    signature = await sharp({ create: { width: 400, height: 100, channels: 4, background: { r: 200, g: 20, b: 20, alpha: 0.5 } } })
      .png()
      .toBuffer();
    stamp = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#16a34a' } }).jpeg().toBuffer();
    // 1:4, taller than any fiscal cap at 40 mm wide.
    tall = await sharp({ create: { width: 100, height: 400, channels: 3, background: '#9333ea' } }).png().toBuffer();
    qr = await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ffffff' } }).png().toBuffer();
  });

  function invoice(overrides: Partial<InvoicePdfData> = {}): InvoicePdfData {
    return {
      company_name: 'Tienda de ejemplo S.A.S.',
      company_nit: '900123456-7',
      company_logo_buffer: logo,
      customer_name: 'Cliente de prueba',
      customer_tax_id: '800214345',
      invoice_number: 'SETP-990',
      invoice_type: 'invoice',
      issue_date: '01/12/2026',
      currency: 'COP',
      items: [{ description: 'Producto A', quantity: 1, unit_price: 1000, discount_amount: 0, tax_amount: 0, total_amount: 1000 }],
      taxes: [],
      subtotal_amount: 1000,
      discount_amount: 0,
      tax_amount: 0,
      withholding_amount: 0,
      total_amount: 1000,
      cufe: 'a'.repeat(96),
      qr_code: 'https://catalogo-vpfe.dian.gov.co/document/searchqr?documentkey=aaa',
      qr_code_buffer: qr,
      tz: 'America/Bogota',
      ...overrides,
    } as InvoicePdfData;
  }

  const inline = (overrides: Partial<PdfPrintImage> = {}): PdfPrintImage => ({
    section_id: 'img_1',
    source: 'media',
    media_id: 1,
    buffer: signature,
    width_mm: 40,
    align: 'center',
    opacity: 1,
    ...overrides,
  });

  const watermark = (overrides: Partial<PdfPrintWatermark> = {}): PdfPrintWatermark => ({
    section_id: 'wm_1',
    source: 'media',
    media_id: 2,
    buffer: stamp,
    width_mm: 60,
    opacity: 0.1,
    position: 'center',
    x_pct: 50,
    y_pct: 50,
    ...overrides,
  });

  const design = (overrides: Partial<PdfPrintDesign> = {}): PdfPrintDesign => ({
    images_before: [],
    images_after: [],
    ...overrides,
  });

  const imageCalls = (calls: Call[], src: Buffer) =>
    calls.filter((c): c is Extract<Call, { op: 'image' }> => c.op === 'image' && c.src === src);

  // ─── Plan from the definition ─────────────────────────────────────

  describe('planPdfPrintDesign', () => {
    it.each(SYSTEM_PRINT_TEMPLATES.map((t) => [t.format_type] as const))(
      'formato de fábrica %s: nada que dibujar distinto (PDF idéntico)',
      (formatType) => {
        const seed = SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === formatType)!;
        const definition = structuredClone(seed.definition) as unknown as PrintFormatDefinition;
        expect(planPdfPrintDesign(definition, { fiscal: FISCAL_FORMATS.has(formatType) })).toBeNull();
      },
    );

    it('logo exacto: ancho pedido; `full` = todo el ancho (el builder acota al papel)', () => {
      const base = { paper: { format: 'letter' }, sections: [] } as unknown as PrintFormatDefinition;
      expect(planPdfPrintDesign({ ...base, logo: { size_mm: 33, sizing: 'exact' } } as PrintFormatDefinition, { fiscal: true })).toEqual({
        logo_width_mm: 33,
        before: [],
        after: [],
      });
      expect(
        planPdfPrintDesign({ ...base, logo: { size_mm: 33, position: 'full', sizing: 'exact' } } as PrintFormatDefinition, { fiscal: true })
          ?.logo_width_mm,
      ).toBe(200);
      // QUI-1442 — `fit` also caps the height, so a vertical logo keeps its size.
      expect(planPdfPrintDesign({ ...base, logo: { size_mm: 28, sizing: 'fit' } } as PrintFormatDefinition, { fiscal: true })).toEqual({
        logo_width_mm: 28,
        logo_max_height_mm: 28,
        before: [],
        after: [],
      });
      // Without `sizing: 'exact'` the logo keeps its legacy box (D1).
      expect(planPdfPrintDesign({ ...base, logo: { size_mm: 33 } } as PrintFormatDefinition, { fiscal: true })).toBeNull();
      // r2 H4 — an exact logo carries its position to the builder.
      expect(
        planPdfPrintDesign({ ...base, logo: { size_mm: 33, position: 'right', sizing: 'exact' } } as PrintFormatDefinition, { fiscal: true }),
      ).toEqual({ logo_width_mm: 33, logo_position: 'right', before: [], after: [] });
    });

    const fiscalDefinition = (extra: object[]) =>
      ({
        paper: { format: 'letter' },
        sections: [
          { id: 'hdr', type: 'fiscal_header', enabled: true, order: 10 },
          { id: 'items', type: 'items_table', enabled: true, order: 20 },
          { id: 'tot', type: 'totals_summary', enabled: true, order: 30 },
          { id: 'qr', type: 'fiscal_qr_section', enabled: true, order: 40 },
          ...extra,
        ],
      }) as unknown as PrintFormatDefinition;

    it('fiscal: antes y después se conservan, en medio se omite (no desplaza el CUFE)', () => {
      const plan = planPdfPrintDesign(
        fiscalDefinition([
          { id: 'top', type: 'image', enabled: true, order: 5, image: { source: 'media', media_id: 7, width_mm: 30, align: 'left', opacity: 80 } },
          { id: 'mid', type: 'image', enabled: true, order: 25, image: { source: 'media', media_id: 8 } },
          { id: 'sig', type: 'image', enabled: true, order: 50, image: { source: 'store_logo', align: 'right' } },
          { id: 'off', type: 'image', enabled: false, order: 60, image: { source: 'media', media_id: 9 } },
        ]),
        { fiscal: true },
      )!;
      expect(plan.before).toEqual([
        { section_id: 'top', source: 'media', media_id: 7, width_mm: 30, align: 'left', opacity: 0.8, max_height_mm: { sheet: 60, roll: 40 } },
      ]);
      expect(plan.after).toEqual([
        { section_id: 'sig', source: 'store_logo', width_mm: 40, align: 'right', opacity: 1, max_height_mm: { sheet: 60, roll: 40 } },
      ]);
      expect(pdfPrintDesignMediaIds(plan)).toEqual([7]);
    });

    it('fiscal: contramarca acotada a 15 %; solo la primera cuenta', () => {
      const plan = planPdfPrintDesign(
        fiscalDefinition([
          { id: 'wm', type: 'image', enabled: true, order: 1, image: { source: 'media', media_id: 3, mode: 'watermark', opacity: 30, watermark_position: 'custom', watermark_x_pct: 120, watermark_y_pct: 25 } },
          { id: 'wm2', type: 'image', enabled: true, order: 2, image: { source: 'media', media_id: 4, mode: 'watermark' } },
        ]),
        { fiscal: true },
      )!;
      expect(plan.watermark).toEqual({
        section_id: 'wm',
        source: 'media',
        media_id: 3,
        width_mm: 40,
        opacity: 0.15,
        position: 'custom',
        x_pct: 100,
        y_pct: 25,
      });
      expect(pdfPrintDesignMediaIds(plan)).toEqual([3]);
    });

    it('no fiscal: una imagen en medio del cuerpo va después; contramarca hasta 30 %', () => {
      const plan = planPdfPrintDesign(
        {
          paper: { format: 'letter' },
          sections: [
            { id: 'hdr', type: 'header', enabled: true, order: 1 },
            { id: 'mid', type: 'image', enabled: true, order: 2, image: { source: 'media', media_id: 5, align: 'full' } },
            { id: 'items', type: 'items_table', enabled: true, order: 3 },
            { id: 'wm', type: 'image', enabled: true, order: 4, image: { source: 'media', media_id: 6, mode: 'watermark', opacity: 30 } },
            { id: 'empty', type: 'image', enabled: true, order: 5, image: {} },
          ],
        } as unknown as PrintFormatDefinition,
        { fiscal: false },
      )!;
      expect(plan.before).toEqual([]);
      expect(plan.after.map((i) => [i.section_id, i.width_mm, i.max_height_mm])).toEqual([['mid', null, undefined]]);
      expect(plan.watermark?.opacity).toBe(0.3);
    });

    it('contramarca con `align: full` heredado: conserva su ancho en mm', () => {
      const plan = planPdfPrintDesign(
        { paper: { format: 'letter' }, sections: [{ id: 'wm', type: 'image', enabled: true, order: 1, image: { source: 'store_logo', mode: 'watermark', align: 'full', width_mm: 60 } }] } as unknown as PrintFormatDefinition,
        { fiscal: false },
      );
      expect(plan!.watermark!.width_mm).toBe(60);
    });

    it('plantilla personalizada: solo el logo exacto', () => {
      expect(
        planPdfPrintDesign(
          {
            paper: { format: 'letter' },
            custom_template: '<div>{{store.name}}</div>',
            sections: [{ id: 'i', type: 'image', enabled: true, order: 1, image: { source: 'media', media_id: 1 } }],
          } as unknown as PrintFormatDefinition,
          { fiscal: false },
        ),
      ).toBeNull();
    });

    it('bytes: la imagen sin bytes (otra tienda, borrada en S3) no se dibuja; store_logo usa el logo', () => {
      const plan = planPdfPrintDesign(
        fiscalDefinition([
          { id: 'a', type: 'image', enabled: true, order: 1, image: { source: 'media', media_id: 7 } },
          { id: 'b', type: 'image', enabled: true, order: 2, image: { source: 'media', media_id: 99 } },
          { id: 'c', type: 'image', enabled: true, order: 50, image: { source: 'store_logo' } },
          { id: 'w', type: 'image', enabled: true, order: 3, image: { source: 'media', media_id: 98, mode: 'watermark' } },
        ]),
        { fiscal: true },
      )!;
      const attached = attachPdfPrintDesignMedia(plan, new Map([[7, signature]]));
      expect(attached.images_before.map((i) => [i.section_id, i.buffer === signature])).toEqual([['a', true]]);
      expect(attached.images_after.map((i) => [i.section_id, i.buffer])).toEqual([['c', undefined]]);
      expect(attached.watermark).toBeUndefined();
    });
  });

  describe('withPdfPrintDesign', () => {
    it('sin diseño devuelve los mismos datos (mismo objeto)', async () => {
      const data = invoice();
      await expect(withPdfPrintDesign(data, undefined, true)).resolves.toBe(data);
    });

    it('pone el ancho exacto del logo y, en rollo, pasa las imágenes a escala de grises', async () => {
      const data = await withPdfPrintDesign(invoice(), design({ logo_width_mm: 25, images_after: [inline()] }), true);
      expect(data.company_logo_width_mm).toBe(25);
      // The red signature comes back gray: every pixel has R = G = B.
      const { data: raw, info } = await sharp(data.print_design!.images_after[0].buffer!)
        .toColourspace('srgb')
        .raw()
        .toBuffer({ resolveWithObject: true });
      expect(raw.length).toBeGreaterThan(0);
      for (let i = 0; i < raw.length; i += info.channels) {
        expect(raw[i]).toBe(raw[i + 1]);
        expect(raw[i + 1]).toBe(raw[i + 2]);
      }
      const sheet = await withPdfPrintDesign(invoice(), design({ images_after: [inline()] }), false);
      expect(sheet.print_design!.images_after[0].buffer).toBe(signature);
    });
  });

  describe('WebP (formato en que Vendix guarda el logo y las imágenes de Apps)', () => {
    let webpLogo: Buffer;
    let webpSignature: Buffer;
    const isPng = (buffer: Buffer | undefined) => !!buffer && buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    beforeAll(async () => {
      webpLogo = await sharp({ create: { width: 300, height: 150, channels: 3, background: '#1d4ed8' } }).webp().toBuffer();
      webpSignature = await sharp({ create: { width: 400, height: 100, channels: 4, background: { r: 200, g: 20, b: 20, alpha: 0.5 } } })
        .webp()
        .toBuffer();
    });

    it('pdfkit no abre WebP por sí solo (por eso se convierte)', () => {
      const doc = new PDFDocument();
      expect(() => (doc as unknown as { openImage(b: Buffer): unknown }).openImage(webpLogo)).toThrow();
    });

    it.each([
      ['hoja', 'letter', false],
      ['rollo', 'thermal_80', true],
    ] as const)('factura en %s: contramarca con logo WebP, firma WebP y logo exacto se dibujan', async (_label, format, roll) => {
      const data = await withPdfPrintDesign(
        invoice({ format, company_logo_buffer: webpLogo }),
        design({
          logo_width_mm: 30,
          images_after: [inline({ buffer: webpSignature })],
          watermark: watermark({ source: 'store_logo', buffer: undefined, media_id: undefined }),
        }),
        roll,
      );
      expect(isPng(data.company_logo_buffer)).toBe(true);
      expect(isPng(data.print_design!.images_after[0].buffer)).toBe(true);
      expect(data.print_design!.watermark).toBeDefined();
      const { calls } = await record(() => InvoicePdfBuilder.generate(data));
      const final = lastPass(calls);
      const logoCalls = imageCalls(final, data.company_logo_buffer!);
      // Watermark + header logo, the header one at the exact width.
      expect(logoCalls).toHaveLength(2);
      expect(logoCalls.some((c) => Math.abs((c.options.width as number) - 30 * PDF_PT_PER_MM) < 0.01)).toBe(true);
      expect(imageCalls(final, data.print_design!.images_after[0].buffer!)).toHaveLength(1);
      expect(final).toContainEqual({ op: 'opacity', value: 0.1 });
    });

    it('remisión: imagen WebP de la galería y contramarca del logo WebP se dibujan', async () => {
      const data = await withPdfPrintDesign(
        { company_logo_buffer: webpLogo, print_design: undefined } as { company_logo_buffer?: Buffer; print_design?: PdfPrintDesign },
        design({ images_before: [inline({ buffer: webpSignature })], watermark: watermark({ source: 'store_logo', buffer: undefined }) }),
        false,
      );
      expect(isPng(data.company_logo_buffer)).toBe(true);
      expect(isPng(data.print_design!.images_before[0].buffer)).toBe(true);
      expect(data.print_design!.watermark?.source).toBe('store_logo');
    });

    it('sin diseño el logo WebP no se toca (mismo objeto, mismo PDF de siempre)', async () => {
      const data = invoice({ company_logo_buffer: webpLogo });
      await expect(withPdfPrintDesign(data, undefined, false)).resolves.toBe(data);
    });

    it('bytes ilegibles: la imagen y la contramarca se descartan y no quedan cajas blancas', async () => {
      const broken = Buffer.from('no es una imagen');
      const data = await withPdfPrintDesign(
        invoice({ format: 'letter' }),
        design({ images_before: [inline({ buffer: broken })], watermark: watermark({ buffer: broken }) }),
        false,
      );
      expect(data.print_design!.images_before).toHaveLength(0);
      expect(data.print_design!.watermark).toBeUndefined();
      const { calls } = await record(() => InvoicePdfBuilder.generate(data));
      expect(calls.some((c) => c.op === 'fill' && c.color === '#ffffff')).toBe(false);
    });

    it('logo ilegible: las imágenes y la contramarca «Logo de la tienda» se descartan', async () => {
      const data = await withPdfPrintDesign(
        invoice({ format: 'letter', company_logo_buffer: Buffer.from('roto') }),
        design({ images_after: [inline({ source: 'store_logo', buffer: undefined })], watermark: watermark({ source: 'store_logo', buffer: undefined }) }),
        false,
      );
      expect(data.print_design!.images_after).toHaveLength(0);
      expect(data.print_design!.watermark).toBeUndefined();
    });
  });

  it.each(['center', 'top', 'bottom', 'top_left', 'top_right', 'bottom_left', 'bottom_right', 'custom'] as const)(
    'contramarca en %s: misma colocación que la capa HTML',
    (position) => {
      const area = { left: 10, top: 20, width: 200, height: 400 };
      const origin = watermarkOrigin({ position, x_pct: 25, y_pct: 75 }, area, 50, 40);
      const expected = {
        center: { x: 85, y: 200 },
        top: { x: 85, y: 20 },
        bottom: { x: 85, y: 380 },
        top_left: { x: 10, y: 20 },
        top_right: { x: 160, y: 20 },
        bottom_left: { x: 10, y: 380 },
        bottom_right: { x: 160, y: 380 },
        custom: { x: 10 + 50 - 25, y: 20 + 300 - 20 },
      }[position];
      expect(origin).toEqual(expected);
    },
  );

  // ─── Fiscal invoice builder ───────────────────────────────────────

  describe('factura pdfkit', () => {
    it('sin diseño: exactamente las mismas llamadas de dibujo', async () => {
      const before = await record(() => InvoicePdfBuilder.generate(invoice()));
      const after = await record(async () => InvoicePdfBuilder.generate(await withPdfPrintDesign(invoice(), undefined, false)));
      const strip = (calls: Call[]) => calls.map((c) => ('src' in c ? { ...c, src: c.src === logo ? 'logo' : c.src === qr ? 'qr' : 'other' } : c));
      expect(strip(after.calls)).toEqual(strip(before.calls));
    });

    it('imagen «antes»: bajo el encabezado y antes del título, 40 mm, centrada, con su opacidad', async () => {
      const { calls } = await record(() =>
        InvoicePdfBuilder.generate(invoice({ format: 'letter', print_design: design({ images_before: [inline({ opacity: 0.6 })] }) })),
      );
      const img = calls.findIndex((c) => c.op === 'image' && c.src === signature);
      const name = calls.findIndex((c) => c.op === 'text' && c.text === 'Tienda de ejemplo S.A.S.');
      const title = calls.findIndex((c) => c.op === 'text' && c.text === 'FACTURA ELECTRONICA DE VENTA');
      expect(name).toBeLessThan(img);
      expect(img).toBeLessThan(title);
      const call = calls[img] as Extract<Call, { op: 'image' }>;
      const width = 40 * PDF_PT_PER_MM;
      expect(call.options.width).toBeCloseTo(width, 3);
      expect(call.options.height).toBeCloseTo(width / 4, 3);
      // letter: 612 pt wide, margin 40 -> content 532.
      expect(call.x).toBeCloseTo(40 + (532 - width) / 2, 1);
      expect(calls[img - 1]).toEqual({ op: 'opacity', value: 0.6 });
    });

    it('imagen «después»: tras la verificación DIAN, alineada a la derecha; `full` ocupa el ancho', async () => {
      const { calls } = await record(() =>
        InvoicePdfBuilder.generate(
          invoice({
            format: 'letter',
            print_design: design({ images_after: [inline({ align: 'right' }), inline({ section_id: 'b', buffer: stamp, width_mm: null, align: 'full' })] }),
          }),
        ),
      );
      const qrIndex = calls.findIndex((c) => c.op === 'image' && c.src === qr);
      const sig = calls.findIndex((c) => c.op === 'image' && c.src === signature);
      const full = calls.findIndex((c) => c.op === 'image' && c.src === stamp);
      const footer = calls.findIndex((c) => c.op === 'text' && c.text.startsWith('Esta factura electronica'));
      expect(qrIndex).toBeLessThan(sig);
      expect(sig).toBeLessThan(full);
      expect(full).toBeLessThan(footer);
      const sigCall = calls[sig] as Extract<Call, { op: 'image' }>;
      expect(sigCall.x + (sigCall.options.width as number)).toBeCloseTo(40 + 532, 1);
      expect((calls[full] as Extract<Call, { op: 'image' }>).options.width).toBeCloseTo(532, 3);
    });

    it('store_logo: dibuja el logo de la tienda con el ancho del bloque', async () => {
      const { calls } = await record(() =>
        InvoicePdfBuilder.generate(invoice({ print_design: design({ images_after: [inline({ source: 'store_logo', buffer: undefined, width_mm: 30 })] }) })),
      );
      const logos = imageCalls(calls, logo);
      expect(logos).toHaveLength(2); // header + block
      expect(logos[1].options.width).toBeCloseTo(30 * PDF_PT_PER_MM, 3);
    });

    it('fiscal: tope de alto 60 mm en hoja y 40 mm en rollo, conservando proporción', async () => {
      const cap = { sheet: 60, roll: 40 };
      const sheet = await record(() =>
        InvoicePdfBuilder.generate(invoice({ format: 'letter', print_design: design({ images_after: [inline({ buffer: tall, max_height_mm: cap })] }) })),
      );
      const s = imageCalls(sheet.calls, tall)[0];
      expect(s.options.height).toBeCloseTo(60 * PDF_PT_PER_MM, 3);
      expect(s.options.width).toBeCloseTo(15 * PDF_PT_PER_MM, 3);

      const roll = await record(() =>
        InvoicePdfBuilder.generate(invoice({ format: 'thermal_80', print_design: design({ images_after: [inline({ buffer: tall, max_height_mm: cap })] }) })),
      );
      for (const call of imageCalls(roll.calls, tall)) {
        expect(call.options.height).toBeCloseTo(40 * PDF_PT_PER_MM, 3);
        expect(call.options.width).toBeCloseTo(10 * PDF_PT_PER_MM, 3);
      }
    });

    it('rollo: la imagen entra en el tiquete medido (el papel crece con ella)', async () => {
      const plain = await record(() => InvoicePdfBuilder.generate(invoice({ format: 'thermal_80' })));
      const withImage = await record(() =>
        InvoicePdfBuilder.generate(invoice({ format: 'thermal_80', print_design: design({ images_after: [inline({ width_mm: 60 })] }) })),
      );
      const height = (pdf: Buffer) => Number(/\/MediaBox \[0 0 [\d.]+ ([\d.]+)\]/.exec(pdf.toString('latin1'))![1]);
      expect(height(withImage.pdf)).toBeGreaterThan(height(plain.pdf));
      expect(pageCount(withImage.pdf)).toBe(1);
      const last = imageCalls(lastPass(withImage.calls), signature);
      expect(last).toHaveLength(1);
      expect(last[0].y + (last[0].options.height as number)).toBeLessThan(height(withImage.pdf));
    });

    it('contramarca: primero en cada página, con su opacidad, y el CUFE y el QR sobre blanco', async () => {
      const many = Array.from({ length: 70 }, (_, i) => ({
        description: `Producto ${i + 1}`,
        quantity: 1,
        unit_price: 1000,
        discount_amount: 0,
        tax_amount: 0,
        total_amount: 1000,
      }));
      const { calls, pdf } = await record(() =>
        InvoicePdfBuilder.generate(invoice({ format: 'letter', items: many, print_design: design({ watermark: watermark() }) })),
      );
      const pages = pageCount(pdf);
      expect(pages).toBeGreaterThan(1);
      // Two passes on a multi-page sheet (the second reserves the QR band).
      const final = lastPass(calls);
      const marks = imageCalls(final, stamp);
      expect(marks).toHaveLength(pages);
      // Every page starts with the watermark: nothing is written on a page before it.
      const pageStarts = [0, ...final.flatMap((c, i) => (c.op === 'page' ? [i] : []))];
      for (const start of pageStarts) {
        const next = final.slice(start + 1);
        const firstImage = next.findIndex((c) => c.op === 'image');
        const firstText = next.findIndex((c) => c.op === 'text');
        expect((next[firstImage] as Extract<Call, { op: 'image' }>).src).toBe(stamp);
        expect(firstImage).toBeLessThan(firstText === -1 ? Infinity : firstText);
      }
      expect(final).toContainEqual({ op: 'opacity', value: 0.1 });
      // Centered on the printable area of the page.
      const w = 60 * PDF_PT_PER_MM;
      expect(marks[0].x).toBeCloseTo(40 + (532 - w) / 2, 1);
      // White box right before the QR of the verification section and of each stamp.
      const qrs = final.flatMap((c, i) => (c.op === 'image' && c.src === qr ? [i] : []));
      expect(qrs.length).toBe(pages);
      for (const i of qrs) {
        expect(final[i - 1]).toEqual({ op: 'fill', color: '#ffffff' });
        expect(final[i - 2].op).toBe('rect');
      }
      // And before the CUFE text.
      const cufe = final.findIndex((c) => c.op === 'text' && c.text === 'a'.repeat(96));
      expect(final[cufe - 1]).toEqual({ op: 'fill', color: '#ffffff' });
    });

    it('r2 H4 · el logo exacto respeta su posición (izquierda, centro, derecha) en hoja y en rollo, como la vista previa', async () => {
      const w = 40 * PDF_PT_PER_MM;
      const logoX = async (format: string, position?: 'left' | 'center' | 'right') => {
        const { calls } = await record(() =>
          InvoicePdfBuilder.generate(
            invoice({ format, company_logo_width_mm: 40, ...(position ? { company_logo_position: position } : {}) } as Partial<InvoicePdfData>),
          ),
        );
        return imageCalls(lastPass(calls), logo)[0].x;
      };
      // Letter: margin 40 pt, content 532 pt; without a position a sheet keeps the logo on the left.
      expect(await logoX('letter')).toBeCloseTo(40, 1);
      expect(await logoX('letter', 'left')).toBeCloseTo(40, 1);
      expect(await logoX('letter', 'center')).toBeCloseTo(40 + (532 - w) / 2, 1);
      expect(await logoX('letter', 'right')).toBeCloseTo(40 + 532 - w, 1);
      // Roll: centred by default (as the composer), left and right when asked.
      const rollCenter = await logoX('thermal_80');
      expect(await logoX('thermal_80', 'center')).toBeCloseTo(rollCenter, 1);
      expect(await logoX('thermal_80', 'left')).toBeLessThan(rollCenter);
      expect(await logoX('thermal_80', 'right')).toBeGreaterThan(rollCenter);
    });

    it('r2 H4 · logo centrado en hoja: el emisor va debajo; a la derecha, a su izquierda sin pasar por debajo', async () => {
      const { calls } = await record(() =>
        InvoicePdfBuilder.generate(invoice({ format: 'letter', company_logo_width_mm: 40, company_logo_position: 'right' })),
      );
      const final = lastPass(calls);
      const name = final.findIndex((c) => c.op === 'text' && c.text === 'Tienda de ejemplo S.A.S.');
      expect(name).toBeGreaterThan(-1);
      expect(imageCalls(final, logo)[0].x).toBeGreaterThan(300);
    });

    it('r2 H4 · con contramarca, el encabezado del emisor, los datos del documento y los impuestos van sobre blanco', async () => {
      const taxes = [{ tax_name: 'IVA', tax_rate: 19, taxable_amount: 1000, tax_amount: 190 }] as InvoicePdfData['taxes'];
      const { calls } = await record(() =>
        InvoicePdfBuilder.generate(invoice({ format: 'letter', taxes, print_design: design({ watermark: watermark() }) })),
      );
      const final = lastPass(calls);
      const whiteBefore = (index: number) => {
        expect(final[index - 1]).toEqual({ op: 'fill', color: '#ffffff' });
        const rect = final[index - 2] as Extract<Call, { op: 'rect' }>;
        expect(rect.op).toBe('rect');
        expect(rect.w).toBeCloseTo(532, 1);
        expect(rect.h).toBeGreaterThan(10);
        return rect;
      };
      // Header: the box goes right before the logo (first thing of the header) and covers it.
      const header = whiteBefore(final.findIndex((c) => c.op === 'image' && c.src === logo));
      expect(header.h).toBeGreaterThanOrEqual(60);
      whiteBefore(final.findIndex((c) => c.op === 'text' && c.text === 'FACTURA ELECTRONICA DE VENTA'));
      whiteBefore(final.findIndex((c) => c.op === 'text' && c.text === 'IMPUESTOS'));
      // The scratch page that measures them never reaches the PDF: one logo, one title.
      expect(imageCalls(final, logo)).toHaveLength(1);
      expect(final.filter((c) => c.op === 'text' && c.text === 'FACTURA ELECTRONICA DE VENTA')).toHaveLength(1);
    });

    it('sin contramarca: ni cajas blancas ni opacidad', async () => {
      const { calls } = await record(() => InvoicePdfBuilder.generate(invoice({ format: 'letter' })));
      expect(calls.some((c) => c.op === 'fill' && c.color === '#ffffff')).toBe(false);
      expect(calls.some((c) => c.op === 'opacity')).toBe(false);
    });

    it('contramarca de logo en rollo cubre todo el tiquete (centro vertical del papel medido)', async () => {
      const { calls, pdf } = await record(() =>
        InvoicePdfBuilder.generate(
          invoice({ format: 'thermal_80', print_design: design({ watermark: watermark({ source: 'store_logo', buffer: undefined, width_mm: 40 }) }) }),
        ),
      );
      const height = Number(/\/MediaBox \[0 0 [\d.]+ ([\d.]+)\]/.exec(pdf.toString('latin1'))![1]);
      const final = lastPass(calls);
      // The first image of the pass is the watermark (drawn before the header logo).
      const mark = final.find((c) => c.op === 'image') as Extract<Call, { op: 'image' }>;
      expect(mark.src).toBe(logo);
      expect(mark.options.width).toBeCloseTo(40 * PDF_PT_PER_MM, 3);
      const centerY = mark.y + (mark.options.height as number) / 2;
      expect(centerY).toBeCloseTo(height / 2, 0);
    });

    it('bytes ilegibles: no se dibujan y el PDF sale igual', async () => {
      const broken = Buffer.from('no es una imagen');
      await expect(
        InvoicePdfBuilder.generate(
          invoice({ print_design: design({ images_before: [inline({ buffer: broken })], watermark: watermark({ buffer: broken }) }) }),
        ),
      ).resolves.toBeInstanceOf(Buffer);
    });
  });

  // ─── Dispatch note builder ────────────────────────────────────────

  describe('remisión pdfkit', () => {
    const note = (overrides: Partial<DispatchNotePdfData> = {}): DispatchNotePdfData =>
      ({
        dispatch_number: 'REM-0042',
        status: 'confirmed',
        issue_date: '01/12/2026',
        company_name: 'Tienda de ejemplo S.A.S.',
        company_nit: '900123456-7',
        company_logo_buffer: logo,
        customer_name: 'Cliente de prueba',
        items: [],
        subtotal_amount: 0,
        discount_amount: 0,
        tax_amount: 0,
        shipping_cost: 0,
        grand_total: 0,
        ...overrides,
      }) as unknown as DispatchNotePdfData;

    it('imágenes antes (bajo el encabezado) y después (tras las firmas), contramarca primero', async () => {
      const { calls } = await record(() =>
        DispatchNotePdfBuilder.generate(
          note({
            print_design: design({
              images_before: [inline({ section_id: 'top', buffer: tall, width_mm: 10, align: 'left' })],
              images_after: [inline()],
              watermark: watermark(),
            }),
          }),
        ),
      );
      const firstImage = calls.find((c) => c.op === 'image') as Extract<Call, { op: 'image' }>;
      expect(firstImage.src).toBe(stamp);
      const top = calls.findIndex((c) => c.op === 'image' && c.src === tall);
      const sig = calls.findIndex((c) => c.op === 'image' && c.src === signature);
      const title = calls.findIndex((c) => c.op === 'text' && /REMISI/i.test(c.text));
      const footer = calls.reduce((last, c, i) => (c.op === 'text' ? i : last), -1);
      expect(top).toBeLessThan(title);
      expect((calls[top] as Extract<Call, { op: 'image' }>).x).toBe(24);
      expect(sig).toBeGreaterThan(title);
      expect(sig).toBeLessThan(footer);
    });

    it('r2 H4 · el logo exacto va donde dice su posición (margen 24 pt, ancho útil 564 pt)', async () => {
      const w = 40 * PDF_PT_PER_MM;
      const logoX = async (position?: 'left' | 'center' | 'right') => {
        const { calls } = await record(() =>
          DispatchNotePdfBuilder.generate(note({ company_logo_width_mm: 40, ...(position ? { company_logo_position: position } : {}) })),
        );
        return imageCalls(calls, logo)[0].x;
      };
      expect(await logoX()).toBeCloseTo(24, 1);
      expect(await logoX('center')).toBeCloseTo(24 + (564 - w) / 2, 1);
      expect(await logoX('right')).toBeCloseTo(24 + 564 - w, 1);
    });

    it('sin diseño: las mismas llamadas', async () => {
      const before = await record(() => DispatchNotePdfBuilder.generate(note()));
      const after = await record(async () => DispatchNotePdfBuilder.generate(await withPdfPrintDesign(note(), undefined, false)));
      expect(after.calls.map((c) => c.op)).toEqual(before.calls.map((c) => c.op));
    });
  });

  // ─── Persisted invoice PDF: which format prints it ────────────────

  describe('InvoicePdfService · diseño del formato que imprime la factura', () => {
    const service = (resolver?: PdfPrintDesignResolver) => {
      const moduleRef = resolver ? ({ get: jest.fn().mockReturnValue(resolver) } as never) : undefined;
      return new InvoicePdfService({} as never, {} as never, {} as never, {} as never, moduleRef);
    };
    const resolve = (s: InvoicePdfService, invoice_type: string) =>
      (s as unknown as { resolvePrintDesign(store: number, invoice: { id: number; invoice_type: string }): Promise<unknown> }).resolvePrintDesign(
        10,
        { id: 5, invoice_type },
      );

    it.each([
      ['sales_invoice', 'fiscal_electronic_invoice'],
      ['pos_equivalent_document', 'fiscal_electronic_invoice'],
      ['credit_note', 'fiscal_credit_note'],
    ])('%s usa el formato %s', async (type, format) => {
      const resolver = { resolveDocumentPdfPrintDesign: jest.fn().mockResolvedValue(design()) };
      await expect(resolve(service(resolver), type)).resolves.toEqual(design());
      expect(resolver.resolveDocumentPdfPrintDesign).toHaveBeenCalledWith(10, format, 5);
    });

    it('nota débito, sin resolutor o con error: PDF de siempre', async () => {
      const resolver = { resolveDocumentPdfPrintDesign: jest.fn().mockRejectedValue(new Error('boom')) };
      await expect(resolve(service(resolver), 'debit_note')).resolves.toBeUndefined();
      expect(resolver.resolveDocumentPdfPrintDesign).not.toHaveBeenCalled();
      await expect(resolve(service(resolver), 'sales_invoice')).resolves.toBeUndefined();
      await expect(resolve(service(), 'sales_invoice')).resolves.toBeUndefined();
    });
  });
});
