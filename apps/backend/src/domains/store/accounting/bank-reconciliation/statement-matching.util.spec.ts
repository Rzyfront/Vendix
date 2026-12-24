import {
  ReconciliationSupport,
  StatementLine,
  proposeMatches,
  splitRepeatedRows,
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

describe('proposeMatches', () => {
  it('prefers the entry whose text also coincides', () => {
    const [match] = proposeMatches(
      [line()],
      [support(), support({ id: 2, description: 'pago qr' })],
    );
    expect(match).toMatchObject({ rule: 'exact', confidence: 1 });
    expect(match.support.id).toBe(2);
  });

  it('falls back to same amount and date, and then to three days with similar text', () => {
    expect(proposeMatches([line()], [support()])[0]).toMatchObject({
      rule: 'amount_date',
      confidence: 0.75,
    });
    expect(
      proposeMatches(
        [line()],
        [support({ date: '2026-11-13', description: 'Pago por QR' })],
      )[0],
    ).toMatchObject({ rule: 'approximate', confidence: 0.5 });
  });

  it.each([
    ['another amount', { amount: 20000.01 }],
    ['the opposite direction', { type: 'debit' as const }],
    ['four days away', { date: '2026-11-14', description: 'Pago QR' }],
    ['a voided entry', { selectable: false }],
  ])('never proposes %s', (_, over) => {
    expect(proposeMatches([line()], [support(over)])).toEqual([]);
  });

  it('uses each record once', () => {
    expect(proposeMatches([line(), line({ id: 2 })], [support()])).toHaveLength(
      1,
    );
  });

  it('does not confuse a sale and an expense with the same id', () => {
    const matches = proposeMatches(
      [line(), line({ id: 2, type: 'debit' })],
      [support({ kind: 'payment' }), support({ kind: 'expense', type: 'debit' })],
    );
    expect(matches.map((match) => match.support.kind)).toEqual([
      'payment',
      'expense',
    ]);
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
