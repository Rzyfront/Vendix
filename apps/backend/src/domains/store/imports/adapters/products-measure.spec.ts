import type { UomRef } from '@common/money-kernel/uom-conversion';
import { parseQuantityCell } from '../normalize/value-parsers';
import {
  asksMeasure,
  columnDecimal,
  costInStock,
  costUnitIn,
  doubtfulQuantity,
  inexactCost,
  measureCard,
  measureNotices,
  measureRow,
  measuredData,
  needsColumn,
  readInStock,
  readMeasureAnswer,
  stockBasis,
  stockUnitOf,
  stockedRow,
  toStock,
  withMeasure,
  withStatedUnits,
  withStocked,
  withoutMeasure,
  type ColumnDecimal,
  type LiveRowInput,
  type MeasureColumn,
} from './products-measure';

/** u5-55 · «12,375 kg» of the file → 12.375 g, $32.000 per kg and $21 per g, as the product editor saves it. */
const CATALOG = new Map<string, UomRef>(
  ([['g', 'mass', 1], ['kg', 'mass', 1000], ['lb', 'mass', 500], ['ml', 'volume', 1], ['L', 'volume', 1000], ['mm', 'length', 1], ['m', 'length', 1000]] as const).map(
    ([code, dimension, factor_to_base], i) => [code, { id: i + 1, code, dimension, factor_to_base }],
  ),
);
const row = (text: string, value: string, unit = '', headers: Partial<Record<'quantity' | 'price' | 'cost', string>> = {}, use: ColumnDecimal = null, own: Partial<MeasureColumn> = {}) => {
  const columns: MeasureColumn[] = [
    { field: 'stock_quantity', header: headers.quantity ?? 'Cantidad', text, ...own },
    { field: 'base_price', header: headers.price ?? 'Precio', text: '32000' },
    { field: 'cost_price', header: headers.cost ?? 'Costo', text: '21000' },
    { field: null, header: 'U.M.', text: unit },
  ];
  return withStatedUnits({ name: 'Queso', stock_quantity: value, base_price: '32000', cost_price: '21000' }, columns, use);
};
const convert = (data: Record<string, unknown>, value: string, cost: number | null = 21_000) => {
  const result = measureRow(data, readMeasureAnswer(value), CATALOG, cost);
  return result.kind === 'measure' ? result : { kind: result.kind, code: (result as { code?: string }).code };
};

describe('products-measure (u5-55)', () => {
  it.each([
    ['la columna de unidad', row('12.3750', '12.3750', 'Kg')],
    ['el título de la cantidad', row('12.3750', '12.3750', '', { quantity: 'Cantidad (kg)' })],
    ['«Kilos» como título', row('12.3750', '12.3750', '', { quantity: 'Kilos' })],
    ['el título del precio', row('12.3750', '12.3750', '', { price: 'Precio por kg' })],
    ['la celda', row('12,3750 kg', '12,3750 kg')],
  ])('lee la unidad de %s', (_name, data) => {
    expect(asksMeasure(data)).toBe(true);
    expect(convert(data, 'measure:kg/')).toMatchObject({
      measure: { unit: 'kg', stock_unit: 'g', scale: 1000, pricing_type: 'weight', quantity: 12_375, cost: 21 },
    });
  });

  it('un entero, una talla o una caja no preguntan nada', () => {
    for (const data of [row('12', '12', 'kg'), row('12', '12', '', { quantity: 'Talla L' }), row('1.500', '1500'), row('24', '24', 'caja')]) {
      expect(asksMeasure(data)).toBe(false);
    }
    expect(measureCard([{ name: 'Caja', data: row('2.5', '2.5', 'caja'), price: 1, cost: 1 }], null, CATALOG)).toBeNull();
  });

  it('un entero en la misma unidad también se convierte; sin unidad o en otra, no', () => {
    expect(convert(row('8', '8', 'kg'), 'measure:kg/')).toMatchObject({ measure: { quantity: 8_000 } });
    expect(convert(row('8', '8'), 'measure:kg/lb')).toEqual({ kind: 'none', code: undefined });
    expect(convert(row('8', '8', 'und'), 'measure:kg/')).toEqual({ kind: 'none', code: undefined });
    expect(convert(row('2.5', '2.5'), 'unit')).toEqual({ kind: 'none', code: undefined });
  });

  it('«12.375» puede ser doce mil: la tarjeta ofrece las dos lecturas', () => {
    const data = row('12.375', '12375', 'kg');
    const card = measureCard([{ name: 'Queso', data, price: 32_000, cost: 21_000 }], null, CATALOG);
    expect(card?.options.map((o) => [o.value, o.description])).toEqual([
      ['measure:kg//decimal', 'Queso: 12,375 kg entran como 12.375 g.'],
      ['measure:kg//thousands', 'Queso: 12.375 kg entran como 12.375.000 g.'],
      ['unit', expect.any(String)],
    ]);
    // Una respuesta que no dijo cómo se lee esa cifra no la convierte: se pregunta.
    expect(convert(data, 'measure:kg/')).toEqual({ kind: 'none', code: undefined });
    expect(convert(data, 'measure:kg//comma')).toEqual({ kind: 'none', code: undefined });
    expect(convert(data, 'measure:kg//decimal')).toMatchObject({ measure: { quantity: 12_375 } });
  });

  it('sin decimales, la respuesta sigue mientras una fila diga su unidad, con el mismo valor; «por unidad», no', () => {
    const rice = [{ name: 'Arroz', data: row('8', '8', 'kg'), price: 4_000, cost: 3_000 }];
    for (const value of ['measure:kg/', 'measure:kg//decimal', 'measure:kg+lb/l/thousands']) {
      const card = measureCard(rice, value, CATALOG);
      expect([card?.options.map((o) => o.value), card?.details]).toEqual([
        [value, 'unit'],
        { message: '1 producto se carga por peso, como respondiste.', rows: 1, kept: true, examples: [expect.objectContaining({ name: 'Arroz', stock_quantity: 8_000 })] },
      ]);
    }
    for (const value of ['unit', 'measure:lb/', null]) expect(measureCard(rice, value, CATALOG)).toBeNull();
  });

  it('«Rollo» dice que no es de una medida; «12,375 gal» puede ser doce y algo', () => {
    const wire = row('2.5', '2.5', 'Rollo', { price: 'Precio por kg' });
    expect(convert(wire, 'measure:kg/kg')).toEqual({ kind: 'none', code: undefined });
    expect(measureCard([{ name: 'Alambre', data: wire, price: 1, cost: 1 }], null, CATALOG)).toBeNull();
    expect(doubtfulQuantity(row('12,375', '12375', 'gal'))).toEqual({ decimal: 12.375, thousands: 12_375, contradicted: false });
  });

  it.each(['Precio x 500 gr', 'Precio 500 g'])('«%s» no fija la unidad del precio; «Precio por 1 kg», sí', (price) => {
    expect(convert(row('7.5', '7.5', 'kg', { price }), 'measure:kg/')).toMatchObject({ measure: { unit: 'kg', scale: 1000, cost: 21 } });
    expect(convert(row('7.5', '7.5', 'kg', { price: 'Precio por 1 lb' }), 'measure:kg/')).toMatchObject({ measure: { unit: 'lb' } });
  });

  it('precio por libra y cantidad en kilos: cada uno en lo suyo', () => {
    const data = row('12.3750', '12.3750', 'kg', { price: 'Precio x lb' });
    expect(convert(data, 'measure:kg/', 10_500)).toMatchObject({ measure: { unit: 'lb', scale: 500, quantity: 12_375, cost: 21 } });
    expect(convert(row('1.5', '1.5', 'kg', { price: 'Precio por litro' }), 'measure:kg/')).toEqual({ kind: 'error', code: 'measure_units_differ' });
  });

  it('nada se redondea callado', () => {
    expect(convert(row('0.12345', '0.12345', 'kg'), 'measure:kg/')).toEqual({ kind: 'error', code: 'measure_not_exact' });
    const result = measureRow(row('12.3750', '12.3750', 'kg'), readMeasureAnswer('measure:kg/'), CATALOG, 18_505);
    expect(result.kind === 'measure' && inexactCost(result)).toEqual({ stored: 18.51, value: 229_061.25, file_value: 228_999.38 });
  });

  it('«12,375» sola y sin unidad se dice: se carga como doce mil; con unidad se pregunta como siempre', () => {
    const alone = row('12,375', '12375', '', {}, 'lone');
    expect([asksMeasure(alone), doubtfulQuantity(alone)]).toEqual([false, { decimal: 12.375, thousands: 12_375, contradicted: false }]);
    expect(doubtfulQuantity(row('12,375', '12375', '', {}, null))).toBeNull();
    expect(doubtfulQuantity(row('12,375', '12375', '', {}, 'lone', { decimal: '.' }))).toBeNull();
    const cheese = row('12,375', '12375', 'kg', {}, 'lone');
    expect(cheese).toEqual(row('12,375', '12375', 'kg'));
  });

  it('el costo sin unidad se toma como el precio, y se dice en la fila y en la tarjeta', () => {
    const data = row('12,3750', '12.3750', 'kg', { price: 'Precio por libra' });
    const result = convert(data, 'measure:kg/') as Extract<ReturnType<typeof measureRow>, { kind: 'measure' }>;
    expect(measureNotices(result).find((n) => n.code === 'measure_cost_as_price')?.message).toBe(
      'El archivo no dice de qué medida es el costo: se toma por lb, como el precio. Si es por kg, corrígelo.',
    );
    const card = (d: Record<string, unknown>) => measureCard([{ name: 'Queso', data: d, price: 1, cost: 21_000 }], null, CATALOG)?.details.message;
    expect(card(data)).toContain('se toma por lb, como el precio.');
    for (const said of [row('12,3750', '12.3750', 'kg', { price: 'Precio por libra', cost: 'Costo por kg' }), row('12,3750', '12.3750', 'kg')]) expect(card(said)).not.toContain('se toma por');
  });

  it('las celdas que carga el escritor van en la unidad del inventario', () => {
    const data = row('12.3750', '12.3750', 'kg');
    const result = convert(data, 'measure:kg/') as { measure: Parameters<typeof withMeasure>[1] };
    expect(measuredData(withMeasure(data, result.measure))).toMatchObject({ stock_quantity: '12375', cost_price: '21', base_price: '32000' });
    expect(measuredData(data)).toBe(data);
  });

  describe('el separador se decide con toda la columna', () => {
    const of = (...cells: (string | [string, string])[]) => columnDecimal(cells.map((c) => (typeof c === 'string' ? { text: c, value: c } : { text: c[0], value: c[1] })));

    it.each([
      ['«7,5»', of('7,5', '1.500'), ','],
      ['«2.250,5 kg»', of('2.250,5 kg', '1.500 kg'), ','],
      ['«1,234.5»', of('1,234.5', '1,500'), '.'],
      ['miles repetidos', of('1.234.567', '12,375'), ','],
      ['«0,125»', of('0,125', '1.500'), ','],
      ['una cifra que se leyó con decimales', of(['12.375', '12.3750'], '1,500'), '.'],
      ['nada, con un solo separador', of('12,375', '1,500'), null],
      ['nada, y es la única con coma', of('12,375', '24'), 'lone'],
      ['nada, y es la única con punto', of('1.500', '24'), null],
      ['nada, con los dos', of('12,375', '1.500'), 'mixed'],
      ['cada una lo suyo', of('7,5', '7.5', '1.500'), 'both'],
      ['nada: enteros y textos', of('12', 'N/A', 'aprox. 2,5'), null],
    ])('%s', (_name, found, expected) => expect(found).toBe(expected));

    it('con la coma probada «1.500» kg son mil quinientos, y «12,375» doce y algo, sin preguntarlo', () => {
      const rice = row('1.500', '1500', 'kg', {}, ',');
      const cheese = row('12,375', '12375', 'kg', {}, ',');
      expect([asksMeasure(rice), asksMeasure(cheese)]).toEqual([false, true]);
      expect(convert(rice, 'measure:kg/')).toMatchObject({ measure: { quantity: 1_500_000 } });
      expect(convert(cheese, 'measure:kg/')).toMatchObject({ measure: { quantity: 12_375 } });
      const card = measureCard([{ name: 'Queso', data: cheese, price: 1, cost: 1 }], null, CATALOG);
      expect(card?.options.map((o) => o.value)).toEqual(['measure:kg/', 'unit']);
      // También en lo que no se pesa: 12,375 cajas no son doce mil.
      expect(row('12,375', '12375', 'caja', {}, ',').stock_quantity).toBe('12.3750');
      expect(row('0,125', '125').stock_quantity).toBe('0.1250');
    });

    it('con los dos separadores y sin prueba, la tarjeta pregunta cuál es el de los decimales', () => {
      const cheese = row('12,375', '12375', 'kg', {}, 'mixed');
      const rice = row('1.500', '1500', 'kg', {}, 'mixed');
      const plain = Array.from({ length: 4 }, (_, i) => ({ name: `P${i}`, data: row('2.5000', '2.5000', 'kg'), price: 1, cost: 1 }));
      const card = measureCard([...plain, { name: 'Queso', data: cheese, price: 1, cost: 1 }, { name: 'Arroz', data: rice, price: 1, cost: 1 }], null, CATALOG);
      expect(card?.options.map((o) => [o.value, o.label, o.description])).toEqual([
        ['measure:kg//comma', 'Sí, por peso, y la coma separa los decimales', 'Queso: 12,375 kg entran como 12.375 g. Arroz: 1.500 kg entran como 1.500.000 g.'],
        ['measure:kg//dot', 'Sí, por peso, y el punto separa los decimales', 'Queso: 12.375 kg entran como 12.375.000 g. Arroz: 1,5 kg entran como 1.500 g.'],
        ['unit', expect.any(String), expect.any(String)],
      ]);
      // Primero lo que cambia con la respuesta.
      expect(card?.details.examples.map((e) => [e.name, e.stock_quantity])).toEqual([['Queso', 12_375], ['Arroz', 1_500_000], ['P0', 2_500]]);
    });

    it('si la columna se contradice no se pregunta ni se adivina', () => {
      const data = row('1.500', '1500', 'kg', {}, 'both');
      expect(asksMeasure(data)).toBe(false);
      expect(doubtfulQuantity(data)).toEqual({ decimal: 1.5, thousands: 1_500, contradicted: true });
    });

    it('manda la respuesta de formato de la persona, también en la celda que ella escribe', () => {
      expect(doubtfulQuantity(row('1500', '1500', 'kg', {}, 'both', { decimal: ',' }))).toBeNull();
      expect(row('12,375', '12375', 'kg', {}, 'both', { decimal: ',', typed: true }).stock_quantity).toBe('12.3750');
      expect(row('1.500', '1500', 'kg', {}, null, { decimal: ',', typed: true }).stock_quantity).toBe('1500');
    });
  });

  describe('la unidad escrita con punto («Kg.») (lista cerrada, 4a M1)', () => {
    /** La columna entera, como la lee «Revisar»: con lo que prueban todas sus celdas. */
    const column = (...texts: string[]) => {
      const cells = texts.map((text) => ({ text, value: text }));
      const use = columnDecimal(cells);
      const read = (text: string) => String(parseQuantityCell(text)?.value);
      return texts.map((text) => row(text, read(text), '', {}, use));
    };
    const stocked = (data: Record<string, unknown>, unit: string) => (convert(data, `measure:${unit}/`) as { measure?: { quantity: number } }).measure?.quantity;

    it.each([
      ['kg', ['0,850 kg', '12,375 kg'], [850, 12_375]],
      ['kg', ['0,850 kg', '12,375 Kg.'], [850, 12_375]],
      ['kg', ['0,850 kg', '12,375Kg.'], [850, 12_375]],
      ['kg', ['0,850 kg', '12,375 Kgs.'], [850, 12_375]],
      ['l', ['0,850 L', '12,375 Lts.'], [850, 12_375]],
      ['lb', ['0,850 lb', '12,3750 Lb.'], [425, 6_187.5]],
      ['kg', ['2,5 Kg.', '12,375 kg'], [2_500, 12_375]],
      ['kg', ['2,5 Kg.', '12,375 Kg.'], [2_500, 12_375]],
      ['kg', ['1.500 kg', '2,5 Kg.'], [1_500_000, 2_500]],
      ['kg', ['1.500 Kg.', '2,5 Kg.'], [1_500_000, 2_500]],
      ['g', ['1.500 gr.', '2,0 gr.'], [1_500, 2]],
    ])('en %s, %j', (unit, texts, expected) => {
      const rows = column(...texts);
      // 6.187,5 g no caben en gramos enteros: queda en error, no redondeado.
      expect(rows.map((data) => stocked(data, unit))).toEqual(expected.map((n) => (Number.isInteger(n) ? n : undefined)));
      for (const data of rows) expect(doubtfulQuantity(data)).toBeNull();
    });

    it.each([[['12,375 Kg.']], [['12,375 Kg.', '8,250 Kg.']], [['12,375 Kg.', '8,250 Kgs.']]])('%j sin nada que lo pruebe: pregunta, con las dos lecturas', (texts) => {
      const rows = column(...texts);
      expect(rows.map(asksMeasure)).toEqual(texts.map(() => true));
      const card = measureCard([{ name: 'Queso', data: rows[0], price: 32_000, cost: 21_000 }], null, CATALOG);
      expect(card?.options.map((o) => o.description)).toEqual(['Queso: 12,375 kg entran como 12.375 g.', 'Queso: 12.375 kg entran como 12.375.000 g.', expect.any(String)]);
      expect(needsColumn(texts[0])).toBe(true);
    });
  });

  it.each(['Kilogramo (kg)', 'KG - Kilogramo', 'KG-Kilogramo', 'KGM', 'KGM - Kilogramo', 'Kilogramos [Kg.]'])('«%s» en la columna de unidad es el kilo', (unit) => {
    const data = row('7,5', '7.5', unit);
    expect(measureCard([{ name: 'Queso', data, price: 1, cost: 1 }], null, CATALOG)?.options[0].value).toBe('measure:kg/');
    expect(convert(data, 'measure:kg/')).toMatchObject({ measure: { quantity: 7_500 } });
  });

  it.each(['Rollo (m)', 'Bulto - kg', 'Caja (12 kg)', 'kg - lb'])('«%s» no dice en qué medida va la cantidad: no se adivina', (unit) => {
    expect(measureCard([{ name: 'Cable', data: row('7,5', '7.5', unit), price: 1, cost: 1 }], null, CATALOG)).toBeNull();
  });

  it.each([['LTR', 'l', 7_500], ['MTR', 'm', 7_500], ['GRM', 'g', undefined], ['MLT', 'ml', undefined]])('el código %s de la DIAN', (code, unit, quantity) => {
    const result = convert(row('7,5', '7.5', code), `measure:${unit}/`) as { measure?: { quantity: number }; code?: string };
    expect([result.measure?.quantity, result.code]).toEqual([quantity, quantity ? undefined : 'measure_not_exact']);
  });

  describe('otros títulos que dicen la unidad', () => {
    const titled = (header: string, text: string) =>
      withStatedUnits({ stock_quantity: '7.5' }, [{ field: 'stock_quantity', header: 'Cantidad', text: '7,5' }, { field: null, header, text }]);

    it.each(['Presentación', 'Unidad base'])('«%s: kg»', (title) => {
      expect(convert(titled(title, 'Kg'), 'measure:kg/')).toMatchObject({ measure: { quantity: 7_500 } });
    });
    it.each(['Caja x 12', 'Rollo', 'M', '500 g', ''])('«Presentación: %s» no dice nada de la cantidad', (text) => {
      expect(titled('Presentación', text)).toEqual({ stock_quantity: '7.5' });
    });
  });

  it('la tarjeta muestra las primeras que sí se convierten', () => {
    const bad = ['250.5', '-3.5', '10.25', '0.5'].map((n, i) => ({ name: `Mala ${i}`, data: row(n, n, 'g'), price: 1, cost: 1 }));
    const good = [{ name: 'Queso', data: row('2.5', '2.5', 'kg'), price: 1, cost: 1 }, { name: 'Jamón', data: row('1.5', '1.5', 'kg'), price: 1, cost: 1 }];
    const card = measureCard([...bad, ...good], null, CATALOG);
    expect(card?.options[0].description).toBe('Queso: 2,5 kg entran como 2.500 g.');
    expect(card?.details.examples.map((e) => e.name)).toEqual(['Queso', 'Jamón']);
    // También cuando ninguna dice su unidad, y con las dos lecturas.
    const plain = measureCard([{ name: 'Mala', data: row('0.12345', '0.12345'), price: 1, cost: 1 }, { name: 'Aceite', data: row('7.5', '7.5'), price: 1, cost: 1 }], null, CATALOG);
    expect(plain?.options[0].description).toBe('Aceite: 7,5 kg entran como 7.500 g.');
    const doubts = measureCard([{ name: 'Mala', data: row('12,375', '12375', 'g'), price: 1, cost: 1 }, { name: 'Queso', data: row('12,375', '12375', 'kg'), price: 1, cost: 1 }], null, CATALOG);
    expect(doubts?.options[0].description).toBe('Queso: 12,375 kg entran como 12.375 g.');
  });

  // Como dueño que sube su Excel, quiero que los 1500 kg de una celda numérica
  // que se ve «1,500» entren como 1.500 kg, para no cargar mil veces menos.
  describe('una celda que es un número de Excel tiene una sola lectura', () => {
    it.each([null, ',', '.', 'both', 'mixed', 'lone'] as const)('«1,500» con la columna en %s son 1.500', (use) => {
      const rice = row('1,500', '1500', 'kg', {}, use, { native: true });
      expect([rice.stock_quantity, asksMeasure(rice), doubtfulQuantity(rice)]).toEqual(['1500', false, null]);
      expect(convert(rice, 'measure:kg/')).toMatchObject({ measure: { quantity: 1_500_000 } });
      expect(row('1,500', '1500', 'und', {}, use, { native: true }).stock_quantity).toBe('1500');
    });

    it('con decimales sigue preguntando, sin otra lectura', () => {
      const cheese = row('12.375', '12.3750', 'kg', {}, ',', { native: true });
      expect([asksMeasure(cheese), doubtfulQuantity(cheese)]).toEqual([true, null]);
      expect(convert(cheese, 'measure:kg/')).toMatchObject({ measure: { quantity: 12_375 } });
    });
  });

  it('cada opción trae su conversión con precio, costo y valor, para verla antes de guardar', () => {
    const plain = measureCard([{ name: 'Aceite', data: row('7.5', '7.5'), price: 9_000, cost: 6_000 }], null, CATALOG);
    const by = plain?.details.examples_by_option ?? {};
    expect([Object.keys(by), plain?.details.examples]).toEqual([['measure:/kg', 'measure:/lb', 'measure:/l', 'measure:/m'], []]);
    expect(by['measure:/l']).toEqual([expect.objectContaining({ stock_quantity: 7_500, stock_unit: 'ml', price: 9_000, price_unit: 'L', stock_cost: 6, stock_value: 45_000 })]);
    const doubt = measureCard([{ name: 'Queso', data: row('12,375', '12375', 'kg'), price: 1, cost: 1 }], null, CATALOG);
    expect(Object.values(doubt?.details.examples_by_option ?? {}).map(([e]) => e.stock_quantity)).toEqual([12_375, 12_375_000]);
  });

  it('«en kilos» también vale para la fila que dice kg, sin volver a preguntar', () => {
    const ham = row('8', '8', 'kg');
    expect(convert(ham, 'measure:/kg')).toMatchObject({ measure: { quantity: 8_000 } });
    expect(measureCard([{ name: 'Jamón', data: ham, price: 1, cost: 1 }], 'measure:/kg', CATALOG)?.options[0].value).toBe('measure:/kg');
    expect(convert(row('8', '8', 'lb'), 'measure:/kg')).toEqual({ kind: 'none', code: undefined });
  });

  it('sin unidad en el archivo, la tarjeta dice que lo entero queda por unidad', () => {
    const card = measureCard([{ name: 'Aceite', data: row('7.5', '7.5'), price: 1, cost: 1 }], null, CATALOG);
    expect(card?.details.message).toContain('Las cantidades enteras que no dicen su unidad se cargan por unidad.');
    const said = [{ name: 'Queso', data: row('7.5', '7.5', 'kg'), price: 1, cost: 1 }];
    expect(measureCard(said, null, CATALOG)?.details.message).not.toContain('enteras');
    expect(measureCard(said, null, CATALOG, true)?.details.message).toContain('Las cantidades enteras que no dicen su unidad se cargan por unidad.');
  });
});

describe('un producto que la tienda ya lleva en otra unidad (u5-60)', () => {
  const unit = (code: string) => CATALOG.get(code) as UomRef;
  const cheese = { stock_uom: unit('g'), price_unit_quantity: 1000, pricing_type: 'weight' };
  const read = (data: Record<string, unknown>, bare = false) => {
    const reading = readInStock(data, unit('g'), CATALOG, null, bare);
    return reading.kind === 'read' ? [reading.quantity, reading.notice] : [reading.kind, (reading as { code?: string }).code];
  };
  const live = (data: Record<string, unknown>, input: Partial<LiveRowInput> = {}) =>
    stockedRow({
      data,
      product: cheese,
      stock: unit('g'),
      catalog: CATALOG,
      answer: null,
      counts: true,
      adds: false,
      file: { base_price: 32_000, sale_price: null, cost_price: null },
      stored: { base_price: 32_000, sale_price: null, cost_price: 21 },
      ...input,
    });

  it('una sola función convierte, exacta y con su signo', () => {
    expect(toStock(7.5, unit('kg'), unit('g'))).toEqual({ quantity: 7_500 });
    expect(toStock(-7.5, unit('kg'), unit('g'))).toEqual({ quantity: -7_500 });
    expect(toStock(500, unit('g'), unit('kg'))).toEqual({ error: expect.stringContaining('no da un número entero de kg') });
    expect(toStock(3_000_000, unit('kg'), unit('g'))).toEqual({ error: expect.stringContaining('más de lo que cabe') });
    expect(toStock(1, unit('L'), unit('g'))).toBeNull();
  });

  it.each([
    ['10 kg', row('10 kg', '10 kg'), [10_000, '10 kg entran como 10.000 g.']],
    ['7,5 kg', row('7,5 kg', '7,5 kg'), [7_500, '7,5 kg entran como 7.500 g.']],
    ['3 lb', row('3', '3', 'lb'), [1_500, '3 lb entran como 1.500 g.']],
    ['500 g', row('500', '500', 'g'), [500, null]],
    ['0', row('0', '0'), [0, null]],
    ['sin unidad', row('10', '10'), ['error', 'stock_unit_required']],
    ['la unidad solo en el título del precio', row('10', '10', '', { price: 'Precio por kg' }), ['error', 'stock_unit_required']],
    ['und', row('10', '10', 'und'), ['error', 'stock_unit_not_converted']],
    ['caja', row('10', '10', 'caja'), ['error', 'stock_unit_not_converted']],
    ['otra dimensión', row('10', '10', 'ml'), ['error', 'stock_unit_not_converted']],
    ['media milésima', row('0.0005', '0.0005', 'kg'), ['error', 'measure_not_exact']],
    ['vacía', row('', ''), ['none', undefined]],
  ])('la cantidad «%s»', (_name, data, expected) => {
    expect(read(data)).toEqual(expected);
  });

  it('en la hoja de existencias un entero sin unidad va en la del producto, y se dice; con decimales, no', () => {
    expect(read(row('10', '10'), true)).toEqual([10, 'Este producto lleva su inventario en g: la cantidad se lee como 10 g.']);
    expect(read(row('7,5', '7.5'), true)).toEqual(['error', 'stock_unit_required']);
  });

  it('el error nombra la unidad del producto y cómo escribirla', () => {
    const reading = readInStock(row('10', '10'), unit('g'), CATALOG);
    expect(reading).toMatchObject({ message: expect.stringMatching(/lleva su inventario en g .*«10 kg» o «10 g»/) });
  });

  it('solo peso, volumen y largo tienen otra unidad; por unidades no hay nada que convertir', () => {
    const each: UomRef = { code: 'unit', dimension: 'count', factor_to_base: 1 };
    expect(stockUnitOf({ stock_uom: each })).toBeNull();
    expect(stockBasis({ stock_uom: null })).toBeNull();
    expect(stockBasis(cheese)).not.toBe(stockBasis({ ...cheese, price_unit_quantity: 1, pricing_type: 'unit' }));
  });

  it('la fila carga lo convertido y se puede volver a leer como la escribió el archivo', () => {
    const data = row('10 kg', '10 kg');
    const { stocked, issues } = live(data);
    expect(issues).toEqual([expect.objectContaining({ field: 'stock_quantity', severity: 'warning', message: '10 kg entran como 10.000 g.' })]);
    const marked = withStocked(data, stocked as NonNullable<typeof stocked>);
    expect(measuredData(marked)).toMatchObject({ stock_quantity: '10000', base_price: '32000' });
    expect(withoutMeasure(marked)).toEqual(data);
  });

  it('el precio va en la unidad que guarda el producto, o la fila lo pregunta', () => {
    const pound = row('10', '10', 'kg', { price: 'Precio por lb' });
    expect(live(pound, { file: { base_price: 16_000, sale_price: null, cost_price: null } }).stocked).toMatchObject({ base_price: 32_000 });
    // 500 g a 32.000: es el precio que ya tiene, por kilo. A 40.000 nadie sabe de qué unidad es.
    expect(live(row('500', '500', 'g')).stocked?.base_price).toBeUndefined();
    const unclear = live(row('500', '500', 'g'), { file: { base_price: 40_000, sale_price: null, cost_price: null } });
    expect(unclear.stocked).toBeNull();
    expect(unclear.issues).toContainEqual(expect.objectContaining({ field: 'base_price', code: 'price_unit_unclear', severity: 'error' }));
  });

  it('el costo de una existencia inicial, por gramo', () => {
    expect(costInStock(21_000, unit('kg'), unit('g'))).toEqual({ cost: 21, exact: true });
    expect(costInStock(21_555, unit('kg'), unit('g'))).toEqual({ cost: 21.56, exact: false });
    expect(costUnitIn(row('10', '10', 'kg'), unit('g'), CATALOG)?.code).toBe('kg');
    expect(costUnitIn(row('10', '10'), unit('g'), CATALOG)?.code).toBe('g');
    expect(costUnitIn(row('10', '10', 'kg', { cost: 'Costo por L' }), unit('g'), CATALOG)).toBeNull();
  });
});
