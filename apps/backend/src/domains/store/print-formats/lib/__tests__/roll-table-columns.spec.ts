import { SYSTEM_PRINT_TEMPLATES } from '../../../../../../prisma/seeds/print-templates.seed';
import { PrintLayoutComposerService } from '../../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../../services/print-template-compiler.service';
import { CLASSIC_KITCHEN_SECTIONS } from '../kitchen-sheet-definition';

/**
 * T150 — tiquete real de una Epson TM-T88V de 80 mm: «PRECI/O» y «$26.00/0».
 * Aquí se mide el HTML que sale del compositor con los avances de Arial negrita.
 */
const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());

const ROLL_80 = { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 1.5, copies: 1 };
const ROLL_58 = { format: 'thermal_58', width_mm: 58, is_roll: true, margin_mm: 1.5, copies: 1 };
const CONTENT_MM = { thermal_80: 69, thermal_58: 45 } as Record<string, number>;

const column = (id: string, key: string, label: string, width_percent: number) => ({
  id, key, label, width_percent, enabled: true, align: 'right', format: 'text',
});
/** Las cuatro columnas del tiquete de la foto. */
const WITH_PRICE = [
  column('d', 'product_name', 'Descripción', 50),
  column('q', 'quantity', 'Cant.', 15),
  column('p', 'unit_price', 'Precio', 15),
  column('t', 'total_price', 'Total', 20),
];

const line = (unit: number, extra: object = {}) => ({
  index: 1,
  product_name: 'Churrasco de Cerdo con papas a la francesa y ensalada de la casa',
  quantity: 1,
  unit_price: unit,
  unit_price_formatted: `$${unit.toLocaleString('es-CO')}`,
  total_price: unit,
  total_price_formatted: `$${unit.toLocaleString('es-CO')}`,
  ...extra,
});

function render(opts: { type?: string; paper: object; columns?: object[]; items: object[]; section?: object; custom?: object }): string {
  const template = SYSTEM_PRINT_TEMPLATES.find((t) => String(t.format_type) === (opts.type ?? 'pos_sale_ticket'))!;
  const def = structuredClone(template.definition) as any;
  def.paper = opts.paper;
  // QUI-1443: la comanda de fábrica ya no lleva tabla; la anterior sigue en las tiendas personalizadas.
  if (opts.type === 'kitchen_ticket') def.sections = structuredClone(CLASSIC_KITCHEN_SECTIONS);
  if (opts.columns) def.columns = opts.columns;
  if (opts.section) Object.assign(def.sections.find((s: any) => /items/.test(s.type)), opts.section);
  const data = {
    store: { name: 'Tienda' },
    document: { id: 1, number: 'T-1', date: '2026-12-26', date_formatted: '26/12/2026' },
    items: opts.items,
    taxes: [],
    totals: { grand_total: 26000, grand_total_formatted: '$26.000' },
    custom_variables: opts.custom,
  } as any;
  return composer.compose(def, data);
}

/** Avance en em de las letras de los títulos y números usados aquí. */
const EM: Record<string, number> = {
  ...Object.fromEntries([...'0123456789$'].map((c) => [c, 0.556])),
  ...Object.fromEntries([...'.,/I '].map((c) => [c, 0.278])),
  '-': 0.333, '%': 0.889, g: 0.611, k: 0.556, b: 0.611, l: 0.278,
  ...Object.fromEntries([...'ABCDHKNRU'].map((c) => [c, 0.722])),
  ...Object.fromEntries([...'EPSV'].map((c) => [c, 0.667])),
  ...Object.fromEntries([...'LTF'].map((c) => [c, 0.611])),
  O: 0.778, G: 0.778, M: 0.833, '#': 0.556,
};
const widestMm = (text: string, pt: number) =>
  Math.max(
    0,
    ...text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(' ').map((word) =>
      [...word].reduce((sum, ch) => {
        if (EM[ch] === undefined) throw new Error(`Falta el avance de «${ch}»`);
        return sum + EM[ch];
      }, 0),
    ),
  ) * pt * 0.3528;

interface Cell { text: string; style: string }
function tableAfter(html: string, marker: string): { heads: Cell[]; rows: Cell[][] } {
  const table = html.slice(html.indexOf(marker)).match(/<table class="(?:print|tax-breakdown)-table">([\s\S]*?)<\/table>/)![1];
  const cells = (row: string, tag: string): Cell[] =>
    [...row.matchAll(new RegExp(`<${tag}(?=[ >])([^>]*)>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => ({ style: m[1], text: m[2] }));
  const [head, body] = table.split('</thead>');
  return { heads: cells(head, 'th'), rows: [...body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => cells(m[1], 'td')) };
}
const widthOf = (cell: Cell) => Number(cell.style.match(/width: ([\d.]+)%/)?.[1] ?? 100 / 3);
const ptOf = (cell: Cell, base: number) => Number(cell.style.match(/font-size: ([\d.]+)pt/)?.[1] ?? base);
const itemsOf = (html: string) => tableAfter(html, 'data-section-id="sec_items"');

/** 1,06 mm: relleno real de la celda (2 px por lado). */
function expectNothingSplit(table: ReturnType<typeof tableAfter>, format: string, basePt = 8.5, skip = [0]): void {
  const mm = (i: number) => (widthOf(table.heads[i]) / 100) * CONTENT_MM[format] - 1.06;
  table.heads.forEach((head, i) => {
    expect(mm(i)).toBeGreaterThanOrEqual(widestMm(head.text.toUpperCase(), ptOf(head, basePt - 1)));
  });
  for (const row of table.rows) {
    row.forEach((cell, i) => {
      if (!skip.includes(i)) expect(mm(i)).toBeGreaterThanOrEqual(widestMm(cell.text, ptOf(cell, basePt)));
    });
  }
  expect(table.heads.reduce((sum, h) => sum + widthOf(h), 0)).toBeCloseTo(100, 1);
}

describe('columnas del tiquete en rollo (T150)', () => {
  it.each([
    ['80 mm, el tiquete de la foto', ROLL_80, [line(26000), line(28000), line(6500)]],
    ['80 mm, hasta $9.999.999', ROLL_80, [line(9999999)]],
    ['58 mm, el tiquete de la foto', ROLL_58, [line(26000)]],
    ['58 mm, hasta $9.999.999', ROLL_58, [line(9999999)]],
  ])('%s: ni un número ni un título se parte', (_name, paper, items) => {
    const table = itemsOf(render({ paper, columns: WITH_PRICE, items }));
    expectNothingSplit(table, paper.format);
    expect(widthOf(table.heads[0])).toBeLessThan(50);
  });

  it('80 mm con la letra de siempre: solo cede la descripción', () => {
    const { heads } = itemsOf(render({ paper: ROLL_80, columns: WITH_PRICE, items: [line(26000)] }));
    expect(widthOf(heads[1])).toBe(15);
    expect(widthOf(heads[2])).toBeGreaterThan(15);
    expect(widthOf(heads[3])).toBe(20);
    expect(heads.some((h) => h.style.includes('font-size'))).toBe(false);
  });

  it.each([ROLL_80, ROLL_58])('$format: cantidad con decimales, descuento e impuesto por línea', (paper) => {
    const item = line(125000, {
      quantity: 12.5,
      quantity_formatted: '12,5 lb',
      unit_price_formatted: '$25.000/kg',
      discount_amount: 5000,
      discount_formatted: '-$5.000',
      tax_rate: 19,
    });
    const html = render({ paper, columns: WITH_PRICE, items: [item] });
    expectNothingSplit(itemsOf(html), paper.format);
    expect(html).toContain('Desc: -$5.000');
    expect(html).toContain('IVA: 19%');
    expect(html).toContain(item.product_name);
  });

  it('80 mm con columnas propias de descuento e impuesto', () => {
    const columns = [
      column('d', 'product_name', 'Descripción', 40),
      column('q', 'quantity', 'Cant.', 10),
      column('p', 'unit_price', 'Precio', 15),
      column('x', 'discount_amount', 'Desc.', 10),
      column('i', 'tax_rate', 'IVA', 10),
      column('t', 'total_price', 'Total', 15),
    ];
    const items = [line(126000, { discount_amount: 5000, discount_formatted: '-$5.000', tax_rate: 19 })];
    expectNothingSplit(itemsOf(render({ paper: ROLL_80, columns, items })), 'thermal_80');
  });

  it.each([
    ['pos_sale_ticket', 'thermal_80', ROLL_80],
    ['pos_sale_ticket', 'thermal_58', ROLL_58],
    ['pos_electronic_invoice', 'thermal_58', ROLL_58],
    ['sales_order_invoice', 'thermal_80', ROLL_80],
    ['kitchen_ticket', 'thermal_80', ROLL_80],
    ['kitchen_ticket', 'thermal_58', ROLL_58],
    ['dispatch_ticket', 'thermal_80', ROLL_80],
    ['dispatch_ticket', 'thermal_58', ROLL_58],
  ])('%s de fábrica en %s (la comanda, con su diseño anterior)', (type, _format, paper) => {
    const template = SYSTEM_PRINT_TEMPLATES.find((t) => String(t.format_type) === type)!.definition as any;
    const table = itemsOf(render({ type, paper, items: [line(26000, { dispatched_qty: 1 })] }));
    const keys = template.columns.filter((c: any) => c.enabled).map((c: any) => c.key);
    const text = keys.flatMap((k: string, i: number) => (['product_name', 'variant_sku'].includes(k) ? [i] : []));
    expectNothingSplit(table, paper.format, template.styles?.font_size_base_pt || 9, text);
  });

  it('respeta los anchos de la tienda cuando todo cabe', () => {
    const own = [44, 14, 21, 21];
    const columns = WITH_PRICE.map((c, i) => ({ ...c, width_percent: own[i] }));
    const { heads } = itemsOf(render({ paper: ROLL_80, columns, items: [line(26000)] }));
    expect(heads.map(widthOf)).toEqual(own);
  });

  it('respeta la letra que la tienda le puso a la sección y no parte nada', () => {
    const html = render({ paper: ROLL_80, columns: WITH_PRICE, items: [line(26000)], section: { style: { font_size_pt: 10 } } });
    const table = itemsOf(html);
    // El título hereda la letra de la sección: no lleva el punto menos de siempre.
    expectNothingSplit(table, 'thermal_80', 10);
    table.heads.forEach((h) => expect(widestMm(h.text.toUpperCase(), ptOf(h, 10))).toBeLessThanOrEqual((widthOf(h) / 100) * CONTENT_MM.thermal_80 - 1.06));
  });

  it('58 mm: productos devueltos y cuotas tampoco parten montos ni fechas', () => {
    const custom = {
      refunds: {
        lines: [{ order_item_id: 1, product_name: 'Combo', refunded_qty: 1, refunded_amount: 9999999, refunded_amount_formatted: '$9.999.999' }],
        refunds: [],
        totals: { refunded_amount: 9999999 },
      },
      credit: {
        total: 9999999, paid_total: 0, balance: 9999999, installments_total: 1, installments_paid: 0, payments: [],
        pending_installments: [{ number: 1, due_date_formatted: '08/01/2027', balance: 9999999, balance_formatted: '$9.999.999', state: 'pending' }],
      },
    };
    const html = render({ paper: ROLL_58, items: [line(26000)], custom });
    for (const marker of ['section-refunds" data', 'section-credit" data']) {
      expectNothingSplit(tableAfter(html, marker), 'thermal_58');
    }
  });

  const TAXES = [
    { name: 'IVA', rate: 19, base_amount: 840336.13, base_formatted: '$840.336,13', tax_amount: 159663.87, tax_formatted: '$159.663,87' },
    { name: 'IVA', rate: 5, base_amount: 9999999, base_formatted: '$9.999.999,00', tax_amount: 499999.95, tax_formatted: '$499.999,95' },
  ];
  const taxesOf = (paper: object, taxes: object[], style?: object) => {
    const template = SYSTEM_PRINT_TEMPLATES.find((t) => String(t.format_type) === 'pos_electronic_invoice')!;
    const def = structuredClone(template.definition) as any;
    def.paper = paper;
    if (style) def.sections.find((s: any) => s.type === 'fiscal_tax_breakdown').style = style;
    const data = { store: { name: 'Tienda' }, document: { id: 1, number: 'T-1' }, items: [line(26000)], taxes, totals: {} } as any;
    return tableAfter(composer.compose(def, data), 'data-section-id="sec_taxes"');
  };

  it.each([
    ['80 mm', ROLL_80, TAXES],
    ['58 mm', ROLL_58, TAXES],
    ['58 mm, una venta de $26.000', ROLL_58, [{ name: 'IVA', rate: 19, base_formatted: '$21.848,74', tax_formatted: '$4.151,26' }]],
  ])('factura POS, discriminación de impuestos en %s: ningún monto se parte', (_name, paper, taxes) => {
    expectNothingSplit(taxesOf(paper, taxes), paper.format);
  });

  it('discriminación de impuestos en 58 mm con la letra propia de la sección', () => {
    expectNothingSplit(taxesOf(ROLL_58, TAXES, { font_size_pt: 10 }), 'thermal_58', 10);
  });

  it('discriminación de impuestos: en carta la tabla no cambia', () => {
    const paper = { format: 'letter', width_mm: 215.9, height_mm: 279.4, is_roll: false, margin_mm: 10, copies: 1 };
    const { heads, rows } = taxesOf(paper, TAXES);
    expect([...heads, ...rows.flat()].some((c) => /width|font-size/.test(c.style))).toBe(false);
  });

  it.each([ROLL_80, ROLL_58])('$format sin la columna de descripción: cede la que tenga espacio de sobra', (paper) => {
    const columns = [
      column('q', 'quantity', 'Cant.', 60),
      column('p', 'unit_price', 'Precio', 15),
      column('t', 'total_price', 'Total', 25),
    ];
    const table = itemsOf(render({ paper, columns, items: [line(9999999)] }));
    expectNothingSplit(table, paper.format, 8.5, []);
    expect(widthOf(table.heads[0])).toBeLessThan(60);
  });

  it.each([
    ['letter', 215.9, 279.4],
    ['half_letter', 139.7, 215.9],
  ])('%s: la tabla no cambia', (format, width_mm, height_mm) => {
    const paper = { format, width_mm, height_mm, is_roll: false, margin_mm: 10, copies: 1 };
    const { heads, rows } = itemsOf(render({ paper, columns: WITH_PRICE, items: [line(9999999)] }));
    expect(heads.map(widthOf)).toEqual([50, 15, 15, 20]);
    expect([...heads, ...rows[0]].some((c) => c.style.includes('font-size'))).toBe(false);
  });
});
