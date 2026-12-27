/**
 * V17 — el tiquete de despacho dice qué se entrega: cajas y sus unidades,
 * variante, adiciones, nota y peso con unidad. Del proveedor real al HTML.
 */
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../prisma/seeds/print-templates.seed';
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../services/print-template-compiler.service';
import { DispatchTicketDataProvider } from './dispatch-ticket.provider';
import { PosSaleTicketDataProvider } from './pos-sale-ticket.provider';
import {
  formatTicketLinePackage,
  formatTicketPortionQuantity,
} from './ticket-line-quantity.util';

const GRAMS = { stock_uom: { code: 'g', dimension: 'mass' } };
const PIECES = { stock_uom: { code: 'unit', dimension: 'count' } };

const LINES = {
  soda: { id: 1, product_name: 'Gaseosa', quantity: 2, stock_units_consumed: 12, products: PIECES },
  shirt: {
    id: 2,
    product_name: 'Camiseta',
    quantity: 1,
    variant_attributes: '"Talla: M"',
    order_item_options: [{ option_name: 'Tocineta', note: 'bien tostada' }],
    notes: '[BOOKING:{"date":"2026-12-24"}] Envolver para regalo',
  },
  cheese: { id: 3, product_name: 'Queso', quantity: 750, products: GRAMS },
  cap: { id: 4, product_name: 'Gorra', quantity: 3 },
};

/** Unidades del catálogo `units_of_measure`. */
const UNITS = new Map([
  ['g', { factor: 1, isCount: false }],
  ['kg', { factor: 1000, isCount: false }],
  ['lb', { factor: 500, isCount: false }],
  ['unit', { factor: 1, isCount: true }],
  ['doc', { factor: 12, isCount: true }],
]);

function modelOf(order_items: object[], dispatched: Record<number, number> = {}): any {
  return (new DispatchTicketDataProvider({} as any) as any).mapOrderToDispatchTicket({
    id: 1,
    order_number: 'O-1',
    stores: {},
    order_items,
    dispatch_notes: [
      {
        dispatch_note_items: Object.entries(dispatched).map(([id, q]) => ({
          sales_order_item_id: Number(id),
          dispatched_quantity: q,
        })),
      },
    ],
  }, undefined, undefined, UNITS);
}

const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());
const factory = () =>
  structuredClone(
    SYSTEM_PRINT_TEMPLATES.find((t) => String(t.format_type) === 'dispatch_ticket')!.definition,
  ) as any;
const compose = (model: any, change: (def: any) => void = () => undefined): string => {
  const def = factory();
  change(def);
  return composer.compose(def, model);
};

describe('tiquete de despacho · detalle de cada línea (V17)', () => {
  it('caja: dice cajas, contenido y unidades totales sin tocar la cantidad guardada', () => {
    const [item] = modelOf([LINES.soda]).items;
    expect(item).toMatchObject({ quantity: 2, package_label: '2 cajas ×6 (12 unidades)' });
  });

  it('variante, adiciones y nota llegan limpias, sin la marca interna de reserva', () => {
    const [item] = modelOf([LINES.shirt]).items;
    expect(item).toMatchObject({
      variant_attributes: 'Talla: M',
      addons: [{ name: 'Tocineta', note: 'bien tostada' }],
      notes: 'Envolver para regalo',
    });
  });

  it('línea de mesa o cotización sin copia de la variante: la toma de la variante vendida', () => {
    const [byAttributes, byName] = modelOf([
      { ...LINES.cap, product_variants: { name: 'x', attributes: { Talla: 'L' } } },
      { ...LINES.cap, product_variants: { name: 'Azul', attributes: null } },
    ]).items;
    expect(byAttributes.variant_attributes).toBe('Talla: L');
    expect(byName.variant_attributes).toBe('Azul');
  });

  it('peso: pedida y despachada con su unidad', () => {
    const [item] = modelOf([LINES.cheese], { 3: 500 }).items;
    expect(item).toMatchObject({
      quantity: 750,
      quantity_formatted: '750 g',
      dispatched_qty: 500,
      dispatched_qty_formatted: '500 g',
    });
  });

  it.each([
    ['gramos', { quantity: 500, sale_unit_code_snapshot: 'g', sale_quantity_snapshot: '750', products: GRAMS }, '500 g'],
    ['libras', { quantity: 150, sale_unit_code_snapshot: 'lb', sale_quantity_snapshot: '0.5', products: GRAMS }, '150 g'],
    ['docenas', { quantity: 12, sale_unit_code_snapshot: 'doc', sale_quantity_snapshot: '2', products: PIECES }, '12'],
    ['docenas, quedan 2 piezas', { quantity: 2, sale_unit_code_snapshot: 'doc', sale_quantity_snapshot: '2', products: PIECES }, '2'],
    ['balanza con el peso editado', { quantity: 1, weight: '0.500', weight_unit: 'kg', sale_unit_code_snapshot: 'g', sale_quantity_snapshot: '750', products: GRAMS }, '0,5 kg'],
    ['unidad fuera del catálogo', { quantity: 12, sale_unit_code_snapshot: 'bulto', sale_quantity_snapshot: '2', products: PIECES }, '12'],
  ])('línea reducida después de vender (%s): dice la cantidad actual', (_name, line, text) => {
    const [item] = modelOf([{ ...LINES.cap, ...line }], { 4: line.quantity }).items;
    expect(item).toMatchObject({ quantity_formatted: text, dispatched_qty_formatted: text });
  });

  it.each([
    ['gramos', { quantity: 750, sale_unit_code_snapshot: 'g', sale_quantity_snapshot: '750', products: GRAMS }, '750 g'],
    ['libras', { quantity: 250, sale_unit_code_snapshot: 'lb', sale_quantity_snapshot: '0.5', products: GRAMS }, '0,5 lb'],
    ['docenas', { quantity: 24, sale_unit_code_snapshot: 'doc', sale_quantity_snapshot: '2', products: PIECES }, '2 doc'],
    ['balanza', { quantity: 1, weight: '0.750', weight_unit: 'kg', sale_unit_code_snapshot: 'g', sale_quantity_snapshot: '750', products: GRAMS }, '750 g'],
    ['producto que pasó de gramos a kilos', { quantity: 750, sale_unit_code_snapshot: 'g', sale_quantity_snapshot: '750', products: { stock_uom: { code: 'kg', dimension: 'mass' } } }, '750 g'],
  ])('línea sin cambios (%s): conserva la unidad en que se vendió', (_name, line, text) => {
    const [item] = modelOf([{ ...LINES.cap, ...line }], { 4: line.quantity }).items;
    expect(item).toMatchObject({ quantity_formatted: text, dispatched_qty_formatted: text });
  });

  it('lee el catálogo de unidades solo si alguna línea anotó la suya', async () => {
    const load = async (line: object) => {
      const findMany = jest.fn().mockResolvedValue([{ code: 'doc', factor_to_base: '12' }]);
      const prisma = {
        orders: { findFirst: jest.fn().mockResolvedValue({ id: 1, stores: {}, order_items: [line] }) },
        store_settings: { findFirst: jest.fn() },
        units_of_measure: { findMany },
      };
      const model = await new DispatchTicketDataProvider(prisma as any).fetchDocumentData(10, 1);
      return { findMany, text: model.items[0].quantity_formatted };
    };
    const dozens = { quantity: 24, sale_unit_code_snapshot: 'doc', sale_quantity_snapshot: '2' };
    expect((await load(dozens)).text).toBe('2 doc');
    expect((await load({ ...dozens, quantity: 12 })).text).toBe('12');
    expect((await load(LINES.cap)).findMany).not.toHaveBeenCalled();
  });

  describe('unidades de conteo en el despacho', () => {
    const print = async (line: object, sent: number) => {
      const units = [
        ['doc', '12', 'count'],
        ['par', '2', 'count'],
        ['ciento', '100', 'count'],
        ['lb', '500', 'mass'],
        ['L', '1000', 'volume'],
      ].map(([code, factor_to_base, dimension]) => ({ code, factor_to_base, dimension }));
      const order = {
        id: 1,
        stores: {},
        order_items: [{ ...LINES.cap, products: PIECES, ...line }],
        dispatch_notes: [
          { dispatch_note_items: [{ sales_order_item_id: 4, dispatched_quantity: sent }] },
        ],
      };
      const prisma = {
        orders: { findFirst: jest.fn().mockResolvedValue(order) },
        store_settings: { findFirst: jest.fn() },
        units_of_measure: { findMany: jest.fn().mockResolvedValue(units) },
      };
      const model = await new DispatchTicketDataProvider(prisma as any).fetchDocumentData(10, 1);
      const item = model.items[0] as any;
      expect(item).toMatchObject({ quantity: (line as any).quantity, dispatched_qty: sent });
      return [item.quantity_formatted, item.dispatched_qty_formatted];
    };
    const sold = (quantity: number, code: string, amount: string, more: object = {}) => ({
      quantity,
      sale_unit_code_snapshot: code,
      sale_quantity_snapshot: amount,
      ...more,
    });

    it.each([
      ['2 docenas, salen 20', sold(24, 'doc', '2'), 20, ['24', '20']],
      ['2 docenas, salen 5', sold(24, 'doc', '2'), 5, ['24', '5']],
      ['3 pares, salen 5', sold(6, 'par', '3'), 5, ['6', '5']],
      ['2 cientos, salen 150', sold(200, 'ciento', '2'), 150, ['200', '150']],
      ['docena y media, salen todas', sold(18, 'doc', '1.5'), 18, ['18', '18']],
      ['docena y media, sale una docena', sold(18, 'doc', '1.5'), 12, ['18', '12']],
    ])('%s: piezas en las dos columnas', async (_name, line, sent, texts) => {
      expect(await print(line, sent)).toEqual(texts);
    });

    it.each([
      ['2 docenas completas', sold(24, 'doc', '2'), 24, ['2 doc', '2 doc']],
      ['2 docenas, sale una', sold(24, 'doc', '2'), 12, ['2 doc', '1 doc']],
      ['2 docenas sin despachar', sold(24, 'doc', '2'), 0, ['2 doc', '0']],
      ['peso', sold(250, 'lb', '0.5', { products: GRAMS }), 125, ['0,5 lb', '0,25 lb']],
      [
        'volumen',
        sold(1500, 'L', '1.5', { products: { stock_uom: { code: 'ml', dimension: 'volume' } } }),
        500,
        ['1,5 L', '0,5 L'],
      ],
    ])('%s: conserva la unidad', async (_name, line, sent, texts) => {
      expect(await print(line, sent)).toEqual(texts);
    });
  });

  it('despacho parcial de cajas: dice también las que salieron', () => {
    const soda = { ...LINES.soda, quantity: 3, stock_units_consumed: 18 };
    const label = (sent: number) => modelOf([soda], { 1: sent }).items[0].package_label;
    expect(label(1)).toBe('3 cajas ×6 (18 unidades). Despachado: 1 caja ×6 (6 unidades)');
    expect(label(3)).toBe('3 cajas ×6 (18 unidades)');
    expect(label(0)).toBe('3 cajas ×6 (18 unidades)');
  });

  it('la vista previa del editor muestra caja, variante, adición, nota y peso', async () => {
    const html = compose(await new DispatchTicketDataProvider({} as any).getSampleData());
    for (const text of ['2 cajas ×6', 'Talla: M', '+ Estampado', 'Nota: Empacar', '>750 g</td>']) {
      expect(html).toContain(text);
    }
  });

  it('la consulta pide unidad, variante y adiciones', async () => {
    const findFirst = jest.fn().mockResolvedValue({ id: 1, stores: {}, order_items: [] });
    const prisma = { orders: { findFirst }, store_settings: { findFirst: jest.fn() } };
    await new DispatchTicketDataProvider(prisma as any).fetchDocumentData(10, 1);
    const { include, where } = findFirst.mock.calls[0][0].include.order_items;
    expect(where).toEqual({ cancelled_at: null });
    expect(Object.keys(include).sort()).toEqual([
      'order_item_options',
      'product_variants',
      'products',
    ]);
  });

  it.each([
    ['thermal_80', 80, true],
    ['thermal_58', 58, true],
    ['letter', 215.9, false],
    ['a4', 210, false],
    ['half_letter', 139.7, false],
  ])('%s: imprime todos los datos', (format, width_mm, is_roll) => {
    const html = compose(modelOf(Object.values(LINES), { 1: 1, 3: 750 }), (def) => {
      def.paper = { ...def.paper, format, width_mm, is_roll };
    });
    for (const text of [
      '2 cajas ×6 (12 unidades)',
      'Talla: M',
      '+ Tocineta — bien tostada',
      'Nota: Envolver para regalo',
      '>750 g</td>',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('BOOKING');
  });

  it.each([
    ['1.500 g', { quantity: 1500, products: GRAMS }, 2.5],
    ['12,5 kg', { quantity: 1, weight: '12.5', weight_unit: 'kg' }, 1.95],
    ['1500 piezas', { quantity: 1500 }, 2.23],
  ])('58 mm: %s cabe sin partir el número', (_name, line, numberEm) => {
    const model = modelOf([{ ...LINES.cap, ...line }], { 4: line.quantity });
    const html = compose(model, (def) => {
      def.paper = { ...def.paper, format: 'thermal_58', width_mm: 58, is_roll: true };
    });
    const widthOf = (id: string) =>
      Number(html.match(new RegExp(`<th data-column-id="${id}"[^>]*width: ([\\d.]+)%`))![1]);
    // 48 mm imprimibles; Arial 9 pt; 4 px de relleno. Medido también en Chrome.
    const neededMm = numberEm * 9 * 0.3528 + 1.06;
    for (const id of ['col_qty', 'col_disp']) {
      expect((widthOf(id) / 100) * 48).toBeGreaterThanOrEqual(neededMm);
    }
    const sum = ['col_idx', 'col_desc', 'col_qty', 'col_disp'].reduce((n, id) => n + widthOf(id), 0);
    expect(sum).toBeCloseTo(100);
  });

  // T150: «DESPACHADA» tampoco se parte; con un título corto los anchos no se tocan.
  it('58 mm: si cantidades y títulos caben, los anchos configurados no cambian', () => {
    const html = compose(modelOf([LINES.cap], { 4: 1 }), (def) => {
      def.paper = { ...def.paper, format: 'thermal_58', width_mm: 58, is_roll: true };
      for (const col of def.columns) if (/qty|quantity/.test(col.key)) col.label = 'Und';
    });
    expect(html).toContain('width: 62%');
    expect(html.match(/width: 15%/g)).toHaveLength(2);
  });

  it('producto simple: la fila sale igual que antes', () => {
    const model = modelOf([LINES.cap], { 4: 1 });
    const before = structuredClone(model);
    before.items = [
      { index: 1, product_name: 'Gorra', quantity: 3, dispatched_qty: 1, unit_price: 0, total_price: 0 },
    ];
    expect(compose(model)).toBe(compose(before));
  });

  it('formato personalizado: variante y notas apagadas no salen; la caja sí', () => {
    const html = compose(modelOf([LINES.soda, LINES.shirt]), (def) => {
      const items = def.sections.find((s: any) => s.type === 'items_table');
      items.show_variant_attributes = false;
      items.show_notes = false;
    });
    expect(html).not.toContain('Talla: M');
    expect(html).not.toContain('Envolver');
    expect(html).not.toContain('bien tostada');
    expect(html).toContain('2 cajas ×6 (12 unidades)');
  });

  it('sección propia «dispatch_ticket»: los mismos datos, escapados', () => {
    const model = modelOf([
      ...Object.values(LINES),
      { ...LINES.cap, id: 5, notes: '<b>x</b>' },
    ]);
    const html = (composer as any).renderDispatchTicketSection({}, model);
    for (const text of ['2 cajas ×6 (12 unidades)', 'Talla: M', '+ Tocineta', '750 g']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('recibo de venta (V17)', () => {
  it('dice que la línea es una caja y una pieza sale sin ese dato', () => {
    const { items } = (new PosSaleTicketDataProvider({} as any) as any).mapOrderToStandardModel({
      id: 1,
      order_number: 'POS-1',
      created_at: new Date('2026-12-24T10:00:00Z'),
      payments: [],
      table_sessions: [],
      stores: { addresses: [], store_settings: { settings: {} }, organizations: { addresses: [] } },
      order_items: [LINES.soda, LINES.cap].map((l) => ({ ...l, unit_price: 100, total_price: 200 })),
    });
    expect(items[0]).toMatchObject({ quantity: 2, package_label: '2 cajas ×6 (12 unidades)' });
    expect(items[1].package_label).toBeUndefined();
  });
});

describe('formatTicketLinePackage', () => {
  it('una caja va en singular', () => {
    expect(formatTicketLinePackage({ quantity: 1, stock_units_consumed: 6 })).toBe(
      '1 caja ×6 (6 unidades)',
    );
  });

  it('caja de un producto guardado por peso: el total lleva su unidad', () => {
    expect(
      formatTicketLinePackage({ quantity: 2, stock_units_consumed: 500, products: GRAMS }),
    ).toBe('2 cajas ×250 g (500 g)');
  });

  it('una pesada, una pieza o una línea sin contenido no son cajas', () => {
    expect(
      formatTicketLinePackage({ quantity: 1, weight: '0.750', stock_units_consumed: 750 }),
    ).toBeUndefined();
    expect(formatTicketLinePackage({ quantity: 3, stock_units_consumed: 3 })).toBeUndefined();
    expect(formatTicketLinePackage({ quantity: 3 })).toBeUndefined();
  });
});

describe('formatTicketPortionQuantity', () => {
  it('reparte la unidad elegida al vender y el peso de balanza', () => {
    const pounds = { quantity: 250, sale_unit_code_snapshot: 'lb', sale_quantity_snapshot: '0.5' };
    expect(formatTicketPortionQuantity(pounds, 250)).toBe('0,5 lb');
    expect(formatTicketPortionQuantity(pounds, 125)).toBe('0,25 lb');
    expect(formatTicketPortionQuantity({ quantity: 1, weight: '0.75', weight_unit: 'kg' }, 1)).toBe(
      '0,75 kg',
    );
  });

  it('nada despachado o por pieza: solo el número', () => {
    expect(formatTicketPortionQuantity({ quantity: 750, products: GRAMS }, 0)).toBeUndefined();
    expect(formatTicketPortionQuantity({ quantity: 3 }, 1)).toBeUndefined();
  });
});
