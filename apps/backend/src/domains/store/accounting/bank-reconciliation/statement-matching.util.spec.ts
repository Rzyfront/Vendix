import {
  PROBABLE_BELOW,
  ProposedMatch,
  ReconciliationSupport,
  StatementLine,
  matchSignature,
  proposeMatches,
  splitRepeatedRows,
  suggestMatches,
} from './statement-matching.util';

const line = (over: Partial<StatementLine> = {}): StatementLine => ({
  id: 1,
  date: '2026-11-10',
  description: 'Pago QR',
  amount: 20000,
  type: 'credit',
  ...over,
});
const support = (
  over: Partial<ReconciliationSupport> = {},
): ReconciliationSupport => ({
  kind: 'entry',
  id: 1,
  date: '2026-11-10',
  label: 'AE-1',
  description: 'Venta del día',
  amount: 20000,
  type: 'credit',
  required: true,
  selectable: true,
  ...over,
});

const ids = (matches: ProposedMatch[]) =>
  matches.map((match) => [
    match.line_ids,
    match.supports.map((item) => item.id),
  ]);
const sale = (id: number, over: Partial<ReconciliationSupport> = {}) =>
  support({
    kind: 'payment',
    id,
    label: `Venta ${id}`,
    description: '',
    ...over,
  });

describe('proposeMatches · uno a uno', () => {
  it('prefiere el registro cuya descripción también coincide', () => {
    const [match] = proposeMatches(
      [line()],
      [support(), support({ id: 2, description: 'pago qr' })],
    );
    // Hay otro registro igual: se cruza, pero como probable.
    expect(match).toMatchObject({ rule: 'exact', confidence: 0.75 });
    expect(match.supports[0].id).toBe(2);
  });

  it('lo que queda por descarte de un cruce probable tampoco es seguro', () => {
    const matches = proposeMatches(
      [line(), line({ id: 2, description: 'Transferencia' })],
      [support({ description: 'pago qr' }), support({ id: 2 })],
    );
    expect(ids(matches)).toEqual([
      [[1], [1]],
      [[2], [2]],
    ]);
    expect(matches.every((match) => match.confidence < PROBABLE_BELOW)).toBe(
      true,
    );
    expect(matches[1].reason).toContain('hay otros iguales');
  });

  it('si el otro igual ya tiene su referencia, lo que queda sigue siendo claro', () => {
    const matches = proposeMatches(
      [
        line({ reference: 'TRX-9988776655' }),
        line({ id: 2, description: 'Transferencia' }),
      ],
      [support({ reference: 'TRX-9988776655' }), support({ id: 2 })],
    );
    expect(matches.map((match) => match.confidence)).toEqual([0.98, 0.9]);
  });

  it('mismo valor y día, sin otra opción: claro', () => {
    expect(proposeMatches([line()], [support()])).toMatchObject([
      {
        rule: 'amount_date',
        confidence: 0.9,
        reason: 'Mismo valor, mismo día',
      },
    ]);
  });

  it.each([
    ['2026-11-09', 'Mismo valor, 1 día de diferencia', 0.7],
    ['2026-11-13', 'Mismo valor, 3 días de diferencia', 0.6],
  ])('otro día cercano (%s): probable, con motivo', (date, reason, score) => {
    const [match] = proposeMatches([line()], [support({ date })]);
    expect(match).toMatchObject({ rule: 'approximate', reason });
    expect(match.confidence).toBeCloseTo(score);
    expect(match.confidence).toBeLessThan(PROBABLE_BELOW);
  });

  it('una venta sin banco asignado o un gasto son, como mucho, probables', () => {
    const [match] = proposeMatches([line()], [sale(1, { unassigned: true })]);
    expect(match.confidence).toBeLessThan(PROBABLE_BELOW);
    expect(match.reason).toContain('no tiene banco asignado');
  });

  it.each([
    ['otro valor', { amount: 20000.01 }],
    ['el sentido contrario', { type: 'debit' as const }],
    ['cuatro días', { date: '2026-11-14', description: 'Pago QR' }],
    ['un asiento anulado', { selectable: false }],
    ['un periodo ya cerrado', { closed_period: true }],
  ])('nunca cruza %s', (_, over) => {
    expect(proposeMatches([line()], [support(over)])).toEqual([]);
  });

  it.each([
    ['el mismo día', '2026-11-10'],
    ['un día antes', '2026-11-09'],
    ['tres días después', '2026-11-13'],
  ])('si sobra otro candidato %s, no escoge', (_, date) => {
    expect(
      proposeMatches([line()], [support(), support({ id: 2, date })]),
    ).toEqual([]);
  });

  it('dos movimientos distintos para un registro: tampoco escoge', () => {
    expect(
      proposeMatches(
        [line(), line({ id: 2, description: 'Transferencia' })],
        [support()],
      ),
    ).toEqual([]);
  });

  it('dos movimientos idénticos para un registro: da igual cuál', () => {
    expect(ids(proposeMatches([line(), line({ id: 2 })], [support()]))).toEqual(
      [[[1], [1]]],
    );
  });

  it('dos iguales con dos registros: todos tienen pareja, como probables', () => {
    const matches = proposeMatches(
      [line(), line({ id: 2 })],
      [sale(1), sale(2)],
    );
    expect(ids(matches)).toEqual([
      [[1], [1]],
      [[2], [2]],
    ]);
    expect(matches.every((match) => match.confidence < PROBABLE_BELOW)).toBe(
      true,
    );
  });

  it('la misma venta todos los días: solo queda por revisar cerca de la que sobra', () => {
    const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}`;
    const days = Array.from({ length: 20 }, (_, i) => i + 1);
    const matches = proposeMatches(
      days.slice(0, 19).map((n) => line({ id: n, date: day(n) })),
      days.map((n) => sale(n, { date: day(n) })),
    );
    expect(ids(matches)).toEqual(days.slice(0, 16).map((n) => [[n], [n]]));
  });

  describe('referencia', () => {
    const withReference = line({ reference: 'TRX-9988776655' });
    it('desempata aunque haya otros iguales', () => {
      const [match] = proposeMatches(
        [withReference],
        [sale(1), sale(2, { reference: 'trx9988776655', date: '2026-11-08' })],
      );
      expect(match).toMatchObject({ rule: 'reference', confidence: 0.98 });
      expect(match.supports[0].id).toBe(2);
      expect(match.reason).toBe(
        'Mismo valor, 2 días de diferencia, misma referencia',
      );
      // El motivo se guarda y se muestra: no lleva la referencia.
      expect(match.reason).not.toContain('9988776655');
    });

    it('un número que sale en todos, o una fecha, no identifica nada', () => {
      const repeated = 'cuenta 3000000001 2026-11-10';
      expect(
        proposeMatches(
          [
            line({
              description: `Transferencia recibida por canal digital ${repeated}`,
            }),
            line({ id: 2, amount: 5, description: `Otro ${repeated}` }),
          ],
          [
            sale(1, { description: repeated }),
            sale(2, { description: 'x 20261110' }),
          ],
        ),
      ).toEqual([]);
    });
  });

  it('no confunde una venta y un gasto con el mismo número', () => {
    const matches = proposeMatches(
      [line(), line({ id: 2, type: 'debit' })],
      [
        support({ kind: 'payment' }),
        support({ kind: 'expense', type: 'debit' }),
      ],
    );
    expect(matches.map((match) => match.supports[0].kind)).toEqual([
      'payment',
      'expense',
    ]);
  });

  it('el movimiento del mes vecino se queda con su registro', () => {
    const october = support({ id: 9, date: '2026-10-31' });
    const november = line({ date: '2026-11-01' });
    expect(ids(proposeMatches([november], [october]))).toEqual([[[1], [9]]]);
    expect(
      proposeMatches(
        [november, line({ id: 2, date: '2026-10-31', outside: true })],
        [october],
      ),
    ).toEqual([]);
  });

  it('no repite lo que una persona deshizo', () => {
    const undone = new Set([matchSignature([1], ['entry:1'])]);
    expect(proposeMatches([line()], [support()], undone)).toEqual([]);
  });
});

describe('proposeMatches · grupos con suma exacta', () => {
  const deposit = line({ amount: 60000, date: '2026-11-11' });
  const card = { channel: 'Datáfono' };

  it('un abono con todas las ventas de un medio en un día', () => {
    const [match] = proposeMatches(
      [deposit],
      [
        sale(1, { ...card, amount: 10000 }),
        sale(2, { ...card, amount: 50000 }),
        sale(3, { channel: 'Nequi', amount: 7000 }),
      ],
    );
    expect(match).toMatchObject({
      line_ids: [1],
      rule: 'group',
      reason: 'Suma exacta de 2 registros del 10/11',
    });
    expect(match.supports.map((item) => item.id)).toEqual([1, 2]);
    expect(match.confidence).toBeLessThan(PROBABLE_BELOW);
  });

  it('suma centavos sin errores de redondeo', () => {
    expect(
      proposeMatches(
        [line({ amount: 0.3 })],
        [sale(1, { amount: 0.1 }), sale(2, { amount: 0.2 })],
      ),
    ).toHaveLength(1);
  });

  it.each([
    ['falta un centavo', [10000, 49999.99]],
    ['es solo una parte de las ventas del día', [10000, 50000, 5000]],
  ])('no cruza si %s', (_, amounts) => {
    expect(
      proposeMatches(
        [deposit],
        amounts.map((amount, i) => sale(i + 1, { ...card, amount })),
      ),
    ).toEqual([]);
  });

  it('dos grupos posibles: no escoge', () => {
    expect(
      proposeMatches(
        [deposit],
        [
          sale(1, { amount: 10000 }),
          sale(2, { amount: 50000 }),
          sale(3, { amount: 20000, date: '2026-11-08' }),
          sale(4, { amount: 40000, date: '2026-11-08' }),
        ],
      ),
    ).toEqual([]);
  });

  it('dos abonos que se disputan las mismas ventas: no escoge', () => {
    expect(
      proposeMatches(
        [deposit, { ...deposit, id: 2 }],
        [sale(1, { amount: 10000 }), sale(2, { amount: 50000 })],
      ),
    ).toEqual([]);
  });

  it('una venta que tiene su propio movimiento no entra en un grupo', () => {
    const matches = proposeMatches(
      [deposit, line({ id: 2, amount: 10000 })],
      [sale(1, { amount: 10000 }), sale(2, { amount: 50000 })],
    );
    expect(ids(matches)).toEqual([[[2], [1]]]);
  });

  it('varios movimientos que suman un solo registro', () => {
    const [match] = proposeMatches(
      [line({ amount: 15000 }), line({ id: 2, amount: 5000 })],
      [support()],
    );
    expect(match).toMatchObject({
      line_ids: [1, 2],
      rule: 'group',
      reason: '2 movimientos del 10/11 suman exacto este registro',
    });
  });
});

describe('suggestMatches', () => {
  it('muestra los empates con su motivo', () => {
    const options = suggestMatches(
      [line()],
      [sale(1), sale(2, { date: '2026-11-09' })],
    ).get(1);
    expect(ids(options ?? [])).toEqual([
      [[1], [1]],
      [[1], [2]],
    ]);
    expect(options?.[1].reason).toContain('1 día de diferencia');
  });

  it('ofrece una suma de algunas ventas, sin cruzarla', () => {
    const lines = [line({ amount: 60000 })];
    const supports = [10000, 50000, 5000].map((amount, i) =>
      sale(i + 1, { amount }),
    );
    expect(proposeMatches(lines, supports)).toEqual([]);
    expect(ids(suggestMatches(lines, supports).get(1) ?? [])).toEqual([
      [[1], [1, 2]],
    ]);
  });

  it('demasiadas sumas casuales no explican nada', () => {
    const supports = Array.from({ length: 12 }, (_, i) =>
      sale(i + 1, { amount: 10000 }),
    );
    expect(suggestMatches([line()], supports).size).toBe(0);
  });

  it('sin candidatos no sugiere', () => {
    expect(suggestMatches([line()], [sale(1, { amount: 7 })]).size).toBe(0);
  });

  it('un mes grande responde rápido', () => {
    const day = (i: number) =>
      `2026-11-${String((i % 28) + 1).padStart(2, '0')}`;
    const lines = Array.from({ length: 1000 }, (_, i) =>
      line({
        id: i + 1,
        date: day(i),
        amount: 1000 + i * 7,
        description: `M ${i}`,
      }),
    );
    const supports = Array.from({ length: 1000 }, (_, i) =>
      sale(i + 1, { date: day(i), amount: 1003 + i * 11 }),
    );
    const start = Date.now();
    proposeMatches(lines, supports);
    suggestMatches(lines, supports);
    expect(Date.now() - start).toBeLessThan(5000);
  });
});

describe('splitRepeatedRows', () => {
  const row = {
    date: new Date('2026-11-10T00:00:00.000Z'),
    amount: 20000,
    type: 'credit' as const,
    description: 'Pago QR',
  };

  it('keeps two equal movements of the same file', () => {
    expect(splitRepeatedRows([row, row], [])).toEqual({
      fresh: [row, row],
      repeated: 0,
    });
  });

  it('adds only what is missing when the file is uploaded again', () => {
    expect(splitRepeatedRows([row, row, row], [row, row])).toEqual({
      fresh: [row],
      repeated: 2,
    });
  });

  it('a debit is not the repetition of a credit', () => {
    expect(
      splitRepeatedRows([{ ...row, type: 'debit' }], [row]).fresh,
    ).toHaveLength(1);
  });
});
