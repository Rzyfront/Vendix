/**
 * QUI-1443 · Nueva comanda.
 *
 * Como cocinero en una cocina con ruido, quiero leer la comanda a un metro
 * (mesa, platos, lo que se quita y las notas) para no equivocarme de plato.
 *
 * Pasos: enviar a cocina un pedido de mesa con nota → imprimir la comanda en
 * 80 y en 58 mm → sale sin logo, con la nota en el cuadro negro y cada plato en
 * su bloque. Una tienda con la comanda personalizada sigue con la suya hasta
 * que use «Usar la nueva comanda».
 */
import { SYSTEM_PRINT_TEMPLATES } from '../../../../../../prisma/seeds/print-templates.seed';
import type { PrintFormatDefinition } from '../../interfaces/print-format.interface';
import type { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';
import { PrintFormatsService } from '../../services/print-formats.service';
import { PrintGatewayService } from '../../services/print-gateway.service';
import { PrintLayoutComposerService } from '../../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../../services/print-template-compiler.service';
import { validatePrintFormatDefinition } from '../../schemas/ajv-instance';
import { KitchenOrderEvent, cancelledAt, readKitchenFires } from '../kitchen-fire-log';
import { isDrinksArea, kitchenRestLabel, kitchenTime, shortOrderNumber } from '../kitchen-sheet';
import { CLASSIC_KITCHEN_SECTIONS, usesKitchenSheet } from '../kitchen-sheet-definition';

/** Como llega de la base de datos (JSON). */
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const factory = (): PrintFormatDefinition =>
  clone(
    SYSTEM_PRINT_TEMPLATES.find((t) => t.format_type === 'kitchen_ticket')!.definition,
  ) as unknown as PrintFormatDefinition;

const on58 = (definition: PrintFormatDefinition): PrintFormatDefinition => ({
  ...definition,
  paper: { ...definition.paper, format: 'thermal_58', width_mm: 58 },
});

const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());

/** Solo lo impreso: sin la hoja de estilos. */
const print = (data: unknown, definition = factory()): string =>
  composer
    .compose(definition, data as StandardPrintDataModel, 'dummy')
    .replace(/<style[\s\S]*?<\/style>/g, '');

const order = (over: Record<string, unknown> = {}, doc: Record<string, unknown> = {}) => ({
  store: { name: 'Restaurante de ejemplo', logo_url: 'https://cdn.test/logo.png' },
  document: { is_kitchen_ticket: true, waiter_name: 'Carlos', notes: 'Todo junto, por favor', ...doc },
  kitchen: {
    area: 'Cocina',
    time: '8:42 p. m.',
    place: 'Mesa 12',
    zone: 'Terraza',
    guests: 4,
    order_number: 'ORD2612260128',
    round: 1,
    rest: 'Bebidas: salen en Barra',
  },
  items: [
    { index: 1, quantity: 2, product_name: 'Bandeja paisa', kitchen: { lines: ['Agregado: huevo extra', 'Sin chicharrón'] } },
    { index: 2, quantity: 1, product_name: 'Sopa del día', notes: 'Bien caliente', packaging_label: 'PARA LLEVAR' },
  ],
  taxes: [],
  totals: {},
  ...over,
});

describe('la comanda impresa', () => {
  it('pedido nuevo en 80 mm: área, hora, mesa, ronda, nota, platos y total, sin logo', () => {
    const html = print(order());
    for (const text of [
      'COCINA', '8:42 p. m.', 'Mesa 12', 'Ronda 1 · Pedido #128', 'Terraza', '4 personas', 'Mesero: Carlos',
      'NOTA DE LA ORDEN', 'Todo junto, por favor', 'Bandeja paisa', 'Agregado: huevo extra', 'SIN chicharrón',
      'Sopa del día', 'Bien caliente', 'PARA LLEVAR', '3 platos', 'Bebidas: salen en Barra',
    ]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('<img');
    expect(html).not.toContain('Restaurante de ejemplo');
    expect(html.indexOf('Todo junto')).toBeLessThan(html.indexOf('Bandeja paisa'));
  });

  it('en 58 mm salen los mismos datos y el mesero sin rótulo', () => {
    const html = print(order(), on58(factory()));
    expect(html).toContain('Bandeja paisa');
    expect(html).toContain('<div>Carlos</div>');
    expect(html).not.toContain('Mesero:');
  });

  it('QUI-1525: en 58 mm, con cliente en la hoja, el mesero sí lleva rótulo', () => {
    const html = print(
      order({ kitchen: { place: 'Para llevar', customer: 'Cliente de ejemplo', waiter: 'Carlos Ruiz' } }),
      on58(factory()),
    );
    expect(html).toContain('Cliente de ejemplo');
    expect(html).toContain('Mesero: Carlos Ruiz');
  });

  it('sin nota no queda el cuadro negro; sin ronda, personas, zona ni mesero no queda el rótulo', () => {
    const html = print(order({ kitchen: { place: 'Mesa 12', order_number: '128' } }, { notes: '  ', waiter_name: undefined }));
    expect(html).not.toContain('ks-note');
    expect(html).not.toMatch(/Ronda|persona|Mesero|ks-side|ks-mark/);
    expect(html).toContain('Pedido #128');
  });

  it('la hoja que junta varias áreas cuenta productos', () => {
    expect(print(order({ kitchen: { place: 'Mesa 12', several_areas: true } }))).toContain('3 productos');
  });

  it('cancelación: CANCELADO, plato tachado y cuántos quedan', () => {
    const html = print(
      order({
        kitchen: { area: 'Cocina', place: 'Mesa 12', mark: 'CANCELADO' },
        items: [{ index: 1, quantity: 1, product_name: 'Bandeja paisa', kitchen: { cancelled: { units: 1, before: 2, left: 1 } } }],
      }),
    );
    expect(html).toContain('<div class="ks ks-mark">CANCELADO</div>');
    expect(html).toContain('<div class="ks-name ks-gone">Bandeja paisa</div>');
    expect(html).toContain('Eran 2, queda 1');
  });

  it('en una barra cuenta bebidas y escapa lo que escriba la persona', () => {
    const html = print(
      order(
        { kitchen: { area: 'Barra', mark: 'AGREGADO' }, items: [{ index: 1, quantity: 3, product_name: 'Limonada' }] },
        { notes: '<b>rápido</b>' },
      ),
    );
    expect(html).toContain('<div class="ks ks-mark">AGREGADO</div>');
    expect(html).toContain('3 bebidas');
    expect(html).not.toContain('<b>rápido</b>');
  });
});

/**
 * QUI-1506 · Como dueño de un restaurante, quiero que la comanda pueda mostrar
 * el valor de cada producto, para que el mismo papel diga cuánto cuesta.
 */
describe('QUI-1506: valor de los productos', () => {
  const valued = (value: number | undefined, over: Record<string, unknown> = {}) =>
    order({ items: [{ index: 1, quantity: 2, product_name: 'Hamburguesa', total_price: 0, kitchen: { value, ...over } }] });
  const shown = (definition = factory()): PrintFormatDefinition => ({ ...definition, show_item_values: true });
  const full = (data: unknown, definition: PrintFormatDefinition) =>
    composer.compose(definition, data as StandardPrintDataModel, 'dummy');
  const classic = (): PrintFormatDefinition => ({ ...factory(), sections: clone(CLASSIC_KITCHEN_SECTIONS) });
  const custom = (custom_template: string): PrintFormatDefinition => ({ ...factory(), custom_template });
  const own = '{{#each items}}<b>{{product_name}}</b>{{/each}}';

  it.each([
    ['nueva', factory()],
    ['nueva en 58 mm', on58(factory())],
    ['anterior', classic()],
    ['personalizada', custom(own)],
  ])('apagado, la comanda %s sale idéntica aunque lleguen los valores', (_name, definition) => {
    expect(full(valued(42000), definition)).toBe(full(valued(undefined), definition));
    expect(full(valued(42000), { ...definition, show_item_values: false })).toBe(full(valued(undefined), definition));
  });

  it.each([['80', factory()], ['58', on58(factory())]])('en %s mm sale junto al nombre, que no cambia', (_mm, definition) => {
    const html = print(valued(42000), shown(definition));
    expect(html).toContain(
      '<div class="ks-top"><div class="ks-name">Hamburguesa</div><div class="ks-value">$42.000</div></div>',
    );
    expect(full(valued(42000), shown(definition))).toMatch(/\.ks-top \{[^}]*flex-wrap: wrap/);
  });

  it('una cortesía muestra $0; un plato cancelado no lleva valor', () => {
    expect(print(valued(0), shown())).toContain('<div class="ks-value">$0</div>');
    expect(print(valued(42000, { mark: 'CANCELADO' }), shown())).not.toContain('ks-value');
    expect(print(valued(undefined), shown())).not.toContain('ks-value');
  });

  it('la comanda anterior de la tienda también lo muestra, sin cambiar de diseño', () => {
    const html = print(valued(42000), shown(classic()));
    expect(html).toContain('<span>Hamburguesa</span>');
    expect(html).toContain('>$42.000</span>');
    expect(html).not.toContain('ks-item');
  });

  it('la plantilla personalizada lo lleva junto al nombre, o donde ya usa el total', () => {
    expect(print(valued(42000), shown(custom(own)))).toContain('<b>Hamburguesa · $42.000</b>');
    const withTotal = print(
      valued(42000),
      shown(custom('{{#each items}}<b>{{product_name}}</b><i>{{total_price_formatted}}</i>{{/each}}')),
    );
    expect(withTotal).toContain('<b>Hamburguesa</b><i>$42.000</i>');
  });

  it('el interruptor se guarda y no cuenta como cambiar el diseño', () => {
    const gateway: PrintGatewayService = Object.create(PrintGatewayService.prototype);
    const paper = on58(factory()).paper;
    for (const saved of [{ paper, show_item_values: true }, { ...classic(), paper, show_item_values: true }]) {
      const merged = gateway.mergeDefinition(factory(), clone(saved));
      expect(usesKitchenSheet(merged)).toBe(true);
      expect(merged.show_item_values).toBe(true);
    }
    expect(validatePrintFormatDefinition(clone({ ...shown(), v: 2 })).valid).toBe(true);
  });
});

describe('con la letra agrandada en el editor', () => {
  /** Avances reales de Arial negrita (em), de las letras usadas aquí. */
  const EM: Record<string, number> = {
    ...Object.fromEntries([...'0123456789aceksvxyz'].map((c) => [c, 0.556])),
    ...Object.fromEntries([...'bdghnopqu'].map((c) => [c, 0.611])),
    ...Object.fromEntries([...'ABCDHKNRU'].map((c) => [c, 0.722])),
    ...Object.fromEntries([...'EPSVXY'].map((c) => [c, 0.667])),
    ...Object.fromEntries([...'FLTZ'].map((c) => [c, 0.611])),
    ...Object.fromEntries([...'GOQ'].map((c) => [c, 0.778])),
    ...Object.fromEntries([...' .,:Iijl'].map((c) => [c, 0.334])),
    f: 0.333, t: 0.333, r: 0.389, m: 0.889, w: 0.778, M: 0.833, W: 0.944,
  };
  const em = (value: string) =>
    [...value.normalize('NFD').replace(/[\u0300-\u036f]/g, '')].reduce((sum, c) => sum + EM[c], 0);
  const word = (value: string) => Math.max(...value.split(' ').map(em));

  const at = (width_mm: number, pt: number, place: string, area: string, dish: string) => {
    const definition = width_mm === 58 ? on58(factory()) : factory();
    definition.styles = { ...definition.styles, font_size_base_pt: pt } as PrintFormatDefinition['styles'];
    const html = composer.compose(
      definition,
      order({ kitchen: { area, place, time: '8:42 p. m.' }, items: [{ index: 1, quantity: 1, product_name: dish }] }, {
        waiter_name: undefined,
      }) as unknown as StandardPrintDataModel,
      'dummy',
    );
    /** Tamaño propio del elemento o, si no tiene, el de la hoja de estilos. */
    const font = (cls: string) =>
      Number(
        (new RegExp(`class="[^"]*\\b${cls}(?=[ "])[^>]*font-size: ([\\d.]+)mm`).exec(html) ??
          new RegExp(`\\.${cls} \\{[^}]*font-size: ([\\d.]+)mm`).exec(html))![1],
      );
    const pad = (cls: string) => Number(new RegExp(`\\.${cls} \\{[^}]*padding: [\\d.]+mm ([\\d.]+)mm`).exec(html)![1]);
    const [, qty, gap] = /\.ks-item \{[^}]*columns: ([\d.]+)mm [^;]*; column-gap: ([\d.]+)mm/.exec(html)!.map(Number);
    return { font, pad, dishLeft: qty + gap };
  };

  it.each(
    [80, 58].flatMap((width) =>
      [11, 16, 24].flatMap((pt) => [
        [width, pt, 'Domicilio', 'Peluquería', 'Chicharrón'],
        [width, pt, 'Mesa 12', 'Cocina', 'Churrasco'],
      ]),
    ) as Array<[number, number, string, string, string]>,
  )('%s mm a %s pt: «%s», «%s» y «%s» caben sin partirse', (width, pt, place, area, dish) => {
    const { font, pad, dishLeft } = at(width, pt, place, area, dish);
    const content = width === 58 ? 45 : 69;
    expect(word(place) * font('ks-place')).toBeLessThanOrEqual(content);
    expect((word(area.toUpperCase()) + em('8:42 p. m.')) * font('ks-bar') + pad('ks-bar') * 2).toBeLessThanOrEqual(content);
    expect(word(dish) * font('ks-name')).toBeLessThanOrEqual(content - dishLeft);
  });

  it('con la letra de fábrica las proporciones son las del diseño aprobado', () => {
    const { font } = at(80, 11, 'Mesa 12', 'Cocina', 'Bandeja paisa');
    const px = (value: number) => (value * 69) / 560;
    expect(font('ks-place')).toBeCloseTo(px(78), 2);
    expect(font('ks-bar')).toBeCloseTo(px(30), 2);
    expect(font('ks-name')).toBeCloseTo(px(37), 2);
  });
});

describe('las personalizadas no cambian', () => {
  const gateway: PrintGatewayService = Object.create(PrintGatewayService.prototype);
  const classic = (over: Record<string, unknown> = {}) => ({
    ...factory(),
    sections: clone(CLASSIC_KITCHEN_SECTIONS),
    ...over,
  });

  it('una comanda con el encabezado apagado sigue con sus bloques de antes', () => {
    const sections = clone(CLASSIC_KITCHEN_SECTIONS);
    sections[0].enabled = false;
    const merged = gateway.mergeDefinition(factory(), classic({ sections }));
    expect(usesKitchenSheet(merged)).toBe(false);
    expect(merged.sections.map((s) => [s.id, s.order, s.enabled])).toEqual([
      ['sec_header', 1, false],
      ['sec_table_info', 2, true],
      ['sec_items', 3, true],
      ['sec_notes', 4, true],
    ]);
  });

  it('cambiar solo la letra también es personalizar', () => {
    expect(usesKitchenSheet(gateway.mergeDefinition(factory(), { styles: { font_size_base_pt: 9 } }))).toBe(false);
  });

  it('elegir solo el papel no: usa la nueva en su papel', () => {
    const merged = gateway.mergeDefinition(factory(), classic({ paper: on58(factory()).paper }));
    expect(usesKitchenSheet(merged)).toBe(true);
    expect(merged.paper.format).toBe('thermal_58');
  });

  it('«Usar la nueva comanda» quita la personalización y conserva el papel', async () => {
    const paper = on58(factory()).paper;
    const service = Object.create(PrintFormatsService.prototype);
    service.gateway = { resolveEffectiveConfig: jest.fn().mockResolvedValue({ definition: classic({ paper }) }) };
    service.updateStoreFormat = jest.fn().mockResolvedValue({});
    await service.useNewKitchenDesign(10, 3);
    expect(service.updateStoreFormat).toHaveBeenCalledWith(
      10,
      3,
      'kitchen_ticket',
      { template_id: null, overrides: { v: 2, paper } },
      { label: 'Nueva comanda' },
    );
  });
});

describe('rondas del pedido', () => {
  const fired = (payload: Record<string, unknown>, second = 0): KitchenOrderEvent => ({
    event_type: 'kitchen_fired',
    order_item_id: null,
    payload,
    created_at: new Date(Date.UTC(2026, 11, 24, 1, 0, second)),
  });

  it('cada envío es una ronda; un reenvío no cuenta', () => {
    const log = readKitchenFires([
      fired({ ticket_ids: [1, 2] }),
      fired({ ticket_ids: [3], resend: true }, 100),
      fired({ ticket_ids: [4] }, 200),
    ]);
    expect([...log.rounds]).toEqual([[1, 1], [2, 1], [4, 2]]);
    expect([...log.resent]).toEqual([3]);
    expect(log.together.get(1)).toEqual([1, 2]);
  });

  it('la hora de una cancelación es la de esas mismas unidades', () => {
    const cancel = (units: number, minute: number): KitchenOrderEvent => ({
      event_type: 'item_cancelled',
      order_item_id: 7,
      payload: { quantity_cancelled: units },
      created_at: new Date(Date.UTC(2026, 11, 24, 1, minute)),
    });
    const events = [cancel(1, 5), cancel(2, 9)];
    expect(cancelledAt(events, 7, 1)).toEqual(events[0].created_at);
    expect(cancelledAt(events, 8, 1)).toBeUndefined();
  });

  it('dos cancelaciones de la misma cantidad se distinguen por cuántos había', () => {
    const cancel = (before: number, minute: number): KitchenOrderEvent => ({
      event_type: 'item_cancelled',
      order_item_id: 7,
      payload: { quantity_cancelled: 1, quantity_before: before },
      created_at: new Date(Date.UTC(2026, 11, 24, 1, minute)),
    });
    const events = [cancel(3, 5), cancel(2, 9)];
    expect(cancelledAt(events, 7, 1, 3)).toEqual(events[0].created_at);
    expect(cancelledAt(events, 7, 1, 2)).toEqual(events[1].created_at);
    expect(cancelledAt(events, 7, 1, 9)).toEqual(events[1].created_at);
  });
});

describe('textos de la comanda', () => {
  it('número corto, hora de la tienda y dónde sale el resto', () => {
    expect(shortOrderNumber('ORD2612260128')).toBe('128');
    expect(shortOrderNumber('SVC-10')).toBe('SVC-10');
    expect(kitchenTime(new Date('2026-12-24T01:42:00Z'), 'America/Bogota').replace(/\s/g, ' ')).toBe('8:42 p. m.');
    expect(kitchenRestLabel(['Barra', 'Parrilla'])).toBe('Resto: sale en Parrilla · Bebidas: salen en Barra');
    expect(kitchenRestLabel([])).toBeUndefined();
    expect(isDrinksArea('Barra de sushi')).toBe(false);
  });
});

/**
 * QUI-1507 — 1 hamburguesa y 2 gaseosas: arriba la hamburguesa, y al final
 * «Para entregar» con las 2 gaseosas.
 */
describe('QUI-1507 · «Para entregar»', () => {
  const burger = { index: 1, quantity: 1, product_name: 'Hamburguesa' };
  const soda = {
    index: 2, quantity: 2, product_name: 'Gaseosa', notes: 'Bien fría',
    kitchen: { lines: ['Manzana'], to_deliver: true },
  };

  it.each([['80 mm', factory()], ['58 mm', on58(factory())]])('%s: va aparte y al final', (_l, definition) => {
    const html = print(order({ items: [burger, soda, { ...soda, product_name: 'Agua' }] }), definition);
    const at = ['Hamburguesa', 'Para entregar', 'Gaseosa', 'Manzana', 'Bien fría', 'Agua'].map((t) => html.indexOf(t));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html.match(/Para entregar/g)).toHaveLength(1);
    expect(html).toContain('<span>1 plato</span>');
  });

  it('solo bebidas: cuenta productos, no platos', () => {
    const html = print(order({ items: [soda] }));
    expect(html).toContain('Para entregar');
    expect(html).toContain('<span>2 productos</span>');
  });

  it('sin esos productos la comanda no cambia, ni en su hoja de estilos', () => {
    const html = composer.compose(factory(), order({ items: [burger] }) as any, 'dummy');
    expect(html).not.toContain('ks-deliver');
  });
});

describe('QUI-1512 · «Corrección» de nota o «Para llevar»', () => {
  const corrected = (kitchen: Record<string, unknown> = {}) =>
    order({
      kitchen: { area: 'Cocina', time: '8:42 p. m.', place: 'Mesa 12', mark: 'CORRECCIÓN', ...kitchen },
      items: [
        { index: 1, quantity: 1, product_name: 'Sopa', kitchen: { changes: ['Nota antes: con sal', 'Nota ahora: sin sal'] } },
      ],
    });

  it.each([['80 mm', factory()], ['58 mm', on58(factory())]])('%s: marca, plato, antes y ahora', (_l, definition) => {
    const html = print(corrected(), definition);
    for (const text of ['CORRECCIÓN', 'Sopa', 'Nota antes: con sal', 'Nota ahora: sin sal']) {
      expect(html).toContain(text);
    }
    // La nota de la orden no cambió: no se repite.
    expect(html).not.toContain('Todo junto, por favor');
  });

  it('nota de la orden: dice la de ahora y la de antes', () => {
    const html = print(corrected({ order_note: { before: 'todo junto', after: 'por tiempos' } }));
    expect(html).toContain('NOTA DE LA ORDEN · AHORA');
    expect(html).toContain('por tiempos');
    expect(html).toContain('Nota antes: todo junto');
  });
});
