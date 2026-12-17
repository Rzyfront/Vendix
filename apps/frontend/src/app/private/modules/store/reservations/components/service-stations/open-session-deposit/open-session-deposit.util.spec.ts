import type { DepositQuote, ServiceStation } from '../service-stations.service';
import { openDepositLegend } from './open-session-deposit.util';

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
      text: 'Se descuenta de lo que consuma el cliente; si sobra, se le devuelve o queda a su favor.',
    });
  });

  it('priced service: part of the value of the attention', () => {
    const legend = openDepositLegend(station(), quote(100000, 100000), 50000)!;
    expect(legend.title).toBe('Anticipo obligatorio');
    expect(legend.text).toBe('Es parte del valor de la atención; el saldo lo paga después.');
  });

  it('minimum spend on a station with rental: the rental does not count, so it stays a minimum spend', () => {
    expect(openDepositLegend(station({ leftover_policy: 'minimum_spend' }), quote(100000, 0), 50000)!.title).toBe('Consumo mínimo');
  });

  it('without a quote promises nothing; without a deposit shows nothing', () => {
    expect(openDepositLegend(station(), null, 50000)).toEqual(jasmine.objectContaining({ title: 'Anticipo obligatorio', text: '' }));
    expect(openDepositLegend(station({ deposit_policy: 'none' }), null, 50000)).toBeNull();
    expect(openDepositLegend(null, null, 50000)).toBeNull();
  });

  it('an optional deposit is never required', () => {
    expect(openDepositLegend(station({ deposit_policy: 'optional' }), quote(100000, 100000), 50000)!.title).toBe('Anticipo opcional');
  });
});
