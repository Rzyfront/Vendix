import { stationDepositLegend, StationDepositLegendInput } from './station-deposit-legend.util';

const consumable = (extra: Partial<StationDepositLegendInput> = {}): StationDepositLegendInput => ({
  mode: 'consumable',
  amount: 50000,
  leftoverPolicy: 'refund_or_credit',
  accumulatesConsumption: true,
  ...extra,
});
const rental = (extra: Partial<StationDepositLegendInput> = {}): StationDepositLegendInput => ({
  mode: 'rental',
  amount: 30000,
  total: 100000,
  ...extra,
});

describe('stationDepositLegend (QUI-1283)', () => {
  it('free service, leftover returned or kept: «Anticipo consumible»', () => {
    expect(stationDepositLegend(consumable())).toEqual({
      title: 'Anticipo consumible',
      amount: 50000,
      purpose: 'para reservar',
      text: 'Se descuenta de lo que consumas; si sobra, se te devuelve o queda a tu favor.',
    });
  });

  it('free service with minimum spend: «Consumo mínimo»', () => {
    expect(stationDepositLegend(consumable({ leftoverPolicy: 'minimum_spend' }))).toEqual({
      title: 'Consumo mínimo',
      amount: 50000,
      purpose: 'para reservar',
      text: 'Se descuenta de lo que consumas; lo que no consumas no se devuelve.',
    });
  });

  it('priced service: «Anticipo obligatorio», part of the value, never speaks of consumption', () => {
    const legend = stationDepositLegend(rental({ leftoverPolicy: 'minimum_spend', accumulatesConsumption: true }))!;
    expect(legend.title).toBe('Anticipo obligatorio');
    expect(legend.text).toBe('Es parte del valor de tu reserva; el saldo lo pagas después.');
    expect(legend.text).not.toContain('consum');
  });

  it('the whole value, or nothing left to pay: no balance is mentioned', () => {
    expect(stationDepositLegend(rental({ amount: 100000 }))!.text).toBe('Es el valor completo de tu reserva.');
    expect(stationDepositLegend(rental({ balance: 0 }))!.text).toBe('Es parte del valor de tu reserva.');
    expect(stationDepositLegend(rental({ total: null }))!.text).toBe('Es parte del valor de tu reserva.');
  });

  it('a station that takes no consumption, or whose rules are unknown, promises nothing', () => {
    for (const extra of [
      { accumulatesConsumption: false },
      { accumulatesConsumption: false, leftoverPolicy: 'minimum_spend' as const },
      { accumulatesConsumption: undefined },
      { leftoverPolicy: null },
    ]) {
      expect(stationDepositLegend(consumable(extra))).toEqual({
        title: 'Anticipo obligatorio',
        amount: 50000,
        purpose: 'para reservar',
        text: '',
      });
    }
  });

  it('asks nothing: no legend', () => {
    expect(stationDepositLegend({ mode: 'none', amount: 50000 })).toBeNull();
    expect(stationDepositLegend({ mode: undefined, amount: 50000 })).toBeNull();
    expect(stationDepositLegend(consumable({ amount: 0 }))).toBeNull();
    expect(stationDepositLegend(consumable({ amount: null }))).toBeNull();
  });

  it('an optional deposit is never shown as required', () => {
    for (const input of [
      consumable({ optional: true }),
      consumable({ optional: true, leftoverPolicy: 'minimum_spend' }),
      consumable({ optional: true, accumulatesConsumption: false }),
    ]) {
      const legend = stationDepositLegend(input)!;
      expect(legend.title).toBe('Anticipo opcional');
      expect(legend.purpose).toBe('');
    }
  });

  it('speaks to the staff in third person with the same names', () => {
    const staff = { audience: 'staff' as const };
    expect(stationDepositLegend(consumable(staff))).toEqual(
      jasmine.objectContaining({
        title: 'Anticipo consumible',
        text: 'Se descuenta de lo que consuma el cliente; si sobra, se le devuelve o queda a su favor.',
      }),
    );
    expect(stationDepositLegend(consumable({ ...staff, leftoverPolicy: 'minimum_spend' }))!.text).toBe(
      'Se descuenta de lo que consuma el cliente; lo que no consuma no se devuelve.',
    );
    expect(stationDepositLegend(rental(staff))!.text).toBe('Es parte del valor de la reserva; el saldo lo paga después.');
  });

  it('opening without a booking and a charge apart from the sale change only the first line and the noun', () => {
    expect(stationDepositLegend(consumable({ moment: 'opening' }))!.purpose).toBe('para abrir la estación');
    expect(stationDepositLegend(rental({ moment: 'opening', audience: 'staff' }))!.text).toBe(
      'Es parte del valor de la atención; el saldo lo paga después.',
    );
    expect(stationDepositLegend(consumable({ chargedApart: true }))!.purpose).toBe('para reservar (se cobra aparte)');
  });
});
