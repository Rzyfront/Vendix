import { Prisma } from '@prisma/client';
import { attributeRecorded, compareLeaves, discountRecorded, type BalanceRow, type RecordedAmount } from './double-count.rule';

/**
 * u6-09 · el balance llega después de los saldos a favor de clientes
 * (odd/tasks/importador-universal.md §6.4, §18.6.1): lo que ya se registró
 * con asiento sale del balance una sola vez, y del tercero al que pertenece.
 */

const D = (n: number) => new Prisma.Decimal(n);
const noParent = () => null;
const nothing = () => null;
const digits = (id: string | null) => id;
const advance = (tax_id: string, amount: number, account_code = 'P1'): RecordedAmount => ({
  source: 'advances', account_code, account_name: 'Anticipos', third_party_tax_id: tax_id, third_party_name: `Cliente ${tax_id}`, net: D(-amount),
}) as RecordedAmount;
const row = (net: number, tax_id: string | null = null, code = 'P1'): BalanceRow => ({ code, net: D(net), third_party_tax_id: tax_id });

function discounted(recorded: RecordedAmount[], rows: BalanceRow[]) {
  const accounts = attributeRecorded(recorded, rows.map((r) => r.code), noParent, nothing);
  const taken = discountRecorded(rows, accounts, recorded, digits);
  return {
    accounts,
    leaves: compareLeaves(accounts, rows).map((l) => ({ file: +l.file, recorded: +l.recorded, loads: +l.loads, contrary: l.contrary })),
    rows: taken.rows.map((r) => +r.net),
    lines: taken.lines.map((l) => [l.third_party_tax_id, +l.net]),
  };
}

describe('u6-09 · doble conteo con los saldos a favor', () => {
  it('dos saldos y un balance sin terceros: el pasivo queda una vez', () => {
    const found = discounted([advance('1', 50_000), advance('2', 20_000)], [row(-70_000)]);
    expect(found.accounts[0]).toMatchObject({ leaf: 'P1', how: 'same', sources: new Set(['advances']) });
    expect(found.leaves).toEqual([{ file: -70_000, recorded: -70_000, loads: 0, contrary: false }]);
    expect([found.rows, found.lines]).toEqual([[0], []]);
  });

  it('un balance por tercero descuenta a cada cliente lo suyo', () => {
    const found = discounted([advance('1', 50_000)], [row(-50_000, '1'), row(-30_000, '2')]);
    expect([found.rows, found.lines]).toEqual([[0, -30_000], []]);
  });

  it('dos aperturas del mismo cliente cuentan las dos', () => {
    expect(discounted([advance('1', 50_000), advance('1', 10_000)], [row(-100_000, '1')]).rows).toEqual([-40_000]);
  });

  it('un balance que trae menos de lo registrado carga al otro lado y se avisa', () => {
    expect(discounted([advance('1', 50_000)], [row(-40_000)]).leaves).toEqual([{ file: -40_000, recorded: -50_000, loads: 10_000, contrary: true }]);
  });

  it('los saldos y la cartera en la misma cuenta se suman y dicen de dónde vienen', () => {
    const portfolio = { ...advance('3', 0), source: 'portfolio', net: D(-5_000) } as RecordedAmount;
    const found = discounted([advance('1', 50_000), portfolio], [row(-60_000)]);
    expect(found.accounts[0].sources).toEqual(new Set(['advances', 'portfolio']));
    expect(found.rows).toEqual([-5_000]);
  });
});
