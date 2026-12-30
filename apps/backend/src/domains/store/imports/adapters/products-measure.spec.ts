import type { UomRef } from '@common/money-kernel/uom-conversion';
import { asksMeasure, columnDecimal, doubtfulQuantity, inexactCost, measureCard, measureNotices, measureRow, measuredData, readMeasureAnswer, withMeasure, withStatedUnits, type ColumnDecimal, type MeasureColumn } from './products-measure';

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
      ['un número de Excel con tres decimales', of(['12.375', '12.3750'], '1,500'), '.'],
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

  it('sin unidad en el archivo, la tarjeta dice que lo entero queda por unidad', () => {
    const card = measureCard([{ name: 'Aceite', data: row('7.5', '7.5'), price: 1, cost: 1 }], null, CATALOG);
    expect(card?.details.message).toContain('Las cantidades enteras que no dicen su unidad se cargan por unidad.');
    const said = [{ name: 'Queso', data: row('7.5', '7.5', 'kg'), price: 1, cost: 1 }];
    expect(measureCard(said, null, CATALOG)?.details.message).not.toContain('enteras');
    expect(measureCard(said, null, CATALOG, true)?.details.message).toContain('Las cantidades enteras que no dicen su unidad se cargan por unidad.');
  });
});
