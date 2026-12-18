import type { DepositQuote, ServiceStation } from '../service-stations.service';
import { openDepositError, openDepositLegend } from './open-session-deposit.util';

const station = (extra: Partial<ServiceStation> = {}) =>
  ({
    deposit_policy: 'required',
    deposit_amount: 50000,
    leftover_policy: 'refund_or_credit',
    accumulates_consumption: true,
    ...extra,
  }) as ServiceStation;
const quote = (total: number, covered: number): DepositQuote => ({
  policy: 'required',
  minimum_amount: 50000,
  total_amount: total,
  covered_amount: covered,
});

describe('openDepositLegend (QUI-1283)', () => {
  it('free service: consumable deposit to open the station', () => {
    expect(openDepositLegend(station(), quote(0, 0), 50000)).toEqual({
      title: 'Anticipo consumible',
      amount: 50000,
      purpose: 'para abrir la estación',
      text: 'Se descuenta del consumo; si sobra, se devuelve o queda a favor.',
    });
  });

  it('priced service: part of the value of the attention', () => {
    const legend = openDepositLegend(station(), quote(100000, 100000), 50000)!;
    expect(legend.title).toBe('Anticipo obligatorio');
    expect(legend.text).toBe('Es parte del valor de la atención.');
  });

  it('minimum spend on a station with rental: the rental does not count, so it stays a minimum spend', () => {
    expect(openDepositLegend(station({ leftover_policy: 'minimum_spend' }), quote(100000, 0), 50000)!.title).toBe('Consumo mínimo');
  });

  it('without a quote promises nothing; without a deposit shows nothing', () => {
    expect(openDepositLegend(station(), null, 50000)).toEqual(jasmine.objectContaining({ title: 'Anticipo obligatorio', text: '' }));
    expect(openDepositLegend(station({ deposit_policy: 'none' }), null, 50000)).toBeNull();
    expect(openDepositLegend(null, null, 50000)).toBeNull();
  });

  it('a quote equal to the deposit is a guide: never «valor completo» (the time used is charged later)', () => {
    expect(openDepositLegend(station(), quote(50000, 50000), 50000)!.text).toBe('Es parte del valor de la atención.');
  });

  it('an optional percent deposit of a free service has no amount: it still says it is optional', () => {
    const optional = station({ deposit_policy: 'optional', deposit_amount: null, deposit_amount_mode: 'percent', deposit_percent: 30 });
    for (const q of [null, { ...quote(0, 0), minimum_amount: 0 }]) {
      expect(openDepositLegend(optional, q, 0)).toEqual(jasmine.objectContaining({ title: 'Anticipo opcional', amount: null }));
    }
  });

  it('the notices next to the legend do not use another name (m1)', () => {
    const money = (n: number) => `$${n}`;
    const low = { amount: 10000, method: 'cash', request_id: 'r' };
    const texts = [
      openDepositError(station(), 5, null, 50000, money),
      openDepositError(station(), 5, low, 50000, money),
      openDepositError(station({ deposit_policy: 'optional' }), 5, low, 50000, money),
    ];
    expect(texts[1]).toBe('El anticipo de esta estación es de al menos $50000.');
    expect(texts[2]).toBe(texts[1]);
    for (const text of texts) expect(text).not.toContain('anticipo mínimo');
  });

  it('an optional deposit is never required', () => {
    expect(openDepositLegend(station({ deposit_policy: 'optional' }), quote(100000, 100000), 50000)!.title).toBe('Anticipo opcional');
  });
});
