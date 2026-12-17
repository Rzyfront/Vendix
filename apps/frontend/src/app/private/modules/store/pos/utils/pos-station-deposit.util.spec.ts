import type { CartItem, CartState } from '../models/cart.model';
import {
  consumableDepositLines,
  consumableDepositOffCounterBlocker,
  rentalMinimumBlocker,
  rentalMinimumTotal,
  salePaidNow,
  stationChargeLegend,
  stationChargeOf,
  withStationDeposits,
} from './pos-station-deposit.util';

const money = (amount: number) => `$${amount.toLocaleString('es-CO')}`;

const line = (id: string, booking: Record<string, unknown> | undefined): CartItem =>
  ({ id, product: { id: '1', name: 'Servicio' }, quantity: 1, booking }) as unknown as CartItem;
const stationBooking = (extra: Record<string, unknown> = {}) => ({
  station_id: 3,
  date: '2026-12-02',
  start_time: '09:00',
  end_time: '09:30',
  ...extra,
});
const cartOf = (...items: CartItem[]) => ({ items }) as unknown as CartState;

describe('pos-station-deposit.util (QUI-1193)', () => {
  it('explains a consumable line as a deposit collected apart', () => {
    const item = line(
      'a',
      stationBooking({
        station_charge: {
          mode: 'consumable',
          min_amount: 20000,
          leftover_policy: 'minimum_spend',
          accumulates_consumption: true,
        },
      }),
    );
    expect(stationChargeLegend(item)).toEqual({
      title: 'Consumo mínimo',
      amount: 20000,
      purpose: 'para reservar (se cobra aparte)',
      text: 'Se descuenta de lo que consuma el cliente; lo que no consuma no se devuelve.',
    });
  });

  it('explains a priced line as part of the booking', () => {
    const item = line('a', stationBooking({ station_charge: { mode: 'rental', min_amount: 15000, total_amount: 40000 } }));
    expect(stationChargeLegend(item)).toEqual({
      title: 'Anticipo obligatorio',
      amount: 15000,
      purpose: 'para reservar',
      text: 'Es parte del valor de la reserva; el saldo lo paga después.',
    });
  });

  it('shows nothing when the station asks nothing or the booking is already saved', () => {
    expect(stationChargeLegend(line('a', stationBooking()))).toBeNull();
    expect(
      stationChargeLegend(
        line('a', stationBooking({ booking_id: 5, station_charge: { mode: 'rental', min_amount: 100 } })),
      ),
    ).toBeNull();
    expect(stationChargeOf(line('a', undefined))).toBeNull();
  });

  it('splits the cart into consumable deposits and the rental minimum total', () => {
    const cart = cartOf(
      line('free', stationBooking({ station_charge: { mode: 'consumable', min_amount: 20000 } })),
      line('r1', stationBooking({ station_charge: { mode: 'rental', min_amount: 10000 } })),
      line('r2', stationBooking({ station_charge: { mode: 'rental', min_amount: 5000 } })),
    );
    expect(consumableDepositLines(cart).map((l) => [l.item.id, l.minimum])).toEqual([['free', 20000]]);
    expect(rentalMinimumTotal(cart)).toBe(15000);
  });

  it('mirrors the backend paid-now rule', () => {
    expect(salePaidNow({ method: { type: 'cash' } })).toBe('full');
    expect(salePaidNow({ method: { type: 'wompi' } })).toBe(0);
    expect(salePaidNow({ method: { type: 'wallet' } })).toBe(0);
    expect(
      salePaidNow({
        method: { type: 'cash', original: { system_payment_method: { processing_mode: 'ON_DELIVERY' } } },
      }),
    ).toBe(0);
    expect(salePaidNow({ mode: 'credito', credit: { initialPayment: 3000 }, method: { type: 'cash' } })).toBe(3000);
    expect(salePaidNow({ method: { type: 'wompi' }, legs: [{}, {}] })).toBe('full');
  });

  it('blocks with the amount needed when the payment does not settle the minimum', () => {
    const fmt = (n: number) => `$${n}`;
    expect(rentalMinimumBlocker(15000, 'full', fmt)).toBeNull();
    expect(rentalMinimumBlocker(15000, 15000, fmt)).toBeNull();
    expect(rentalMinimumBlocker(0, 0, fmt)).toBeNull();
    expect(rentalMinimumBlocker(15000, 0, fmt)).toContain('$15000');
    expect(rentalMinimumBlocker(15000, 5000, fmt)).toContain('abono inicial');
  });

  it('attaches the collected deposit only to its consumable line', () => {
    const cart = cartOf(
      line('free', stationBooking({ station_charge: { mode: 'consumable', min_amount: 20000 } })),
      line('r1', stationBooking({ station_charge: { mode: 'rental', min_amount: 10000 } })),
    );
    const deposit = { amount: 20000, method: 'cash', request_id: 'req-1' };
    const merged = withStationDeposits(cart, new Map([['free', deposit], ['r1', deposit]]));
    expect(merged.items[0].booking?.deposit).toEqual(deposit);
    expect(merged.items[1].booking?.deposit).toBeUndefined();
    expect(withStationDeposits(cart, new Map())).toBe(cart);
  });
});

describe('consumableDepositOffCounterBlocker (S2.5, L5)', () => {
  const consumable = line('a', stationBooking({ station_charge: { mode: 'consumable', min_amount: 20000 } }));
  const rental = line('b', stationBooking({ station_charge: { mode: 'rental', min_amount: 15000 } }));

  it('names the deposit and where to schedule the station', () => {
    expect(consumableDepositOffCounterBlocker(cartOf(consumable), money)).toContain('$20.000');
    expect(consumableDepositOffCounterBlocker(cartOf(consumable), money)).toContain('venta de mostrador');
  });

  it('is null for rental lines, plain carts and orders already linked', () => {
    expect(consumableDepositOffCounterBlocker(cartOf(rental), money)).toBeNull();
    expect(consumableDepositOffCounterBlocker(cartOf(line('c', undefined)), money)).toBeNull();
    expect(consumableDepositOffCounterBlocker({ ...cartOf(consumable), linkedOrderId: 5 } as CartState, money)).toBeNull();
  });
});
