import { Prisma } from '@prisma/client';
import {
  CardTerminalDueOrder,
  resolveCardTerminalDue,
  resolveNoteCardTerminalDue,
} from './card-terminal-due';

const payment = (type: string, state: string, amount = 120000) => ({
  state,
  amount: new Prisma.Decimal(amount),
  withheld_amount: new Prisma.Decimal(0),
  store_payment_method: { system_payment_method: { type } },
});

const order = (
  overrides: Partial<CardTerminalDueOrder> = {},
): CardTerminalDueOrder => ({
  state: 'shipped',
  grand_total: new Prisma.Decimal(120000),
  remaining_balance: new Prisma.Decimal(0),
  payments: [payment('voucher', 'pending')],
  ...overrides,
});

describe('resolveCardTerminalDue', () => {
  it('datáfono pendiente con saldo 0: falta cobrar el total', () => {
    expect(resolveCardTerminalDue(order())).toBe(120000);
  });

  it('pago confirmado: ya no falta nada', () => {
    expect(
      resolveCardTerminalDue(order({ payments: [payment('voucher', 'succeeded')] })),
    ).toBe(0);
  });

  it('descuenta lo que ya se pagó por otro medio', () => {
    expect(
      resolveCardTerminalDue(
        order({
          payments: [
            payment('voucher', 'pending'),
            payment('cash', 'succeeded', 20000),
          ],
        }),
      ),
    ).toBe(100000);
  });

  it.each([
    ['transferencia pendiente', { payments: [payment('bank_transfer', 'pending')] }],
    [
      'contra entrega con saldo vivo',
      {
        remaining_balance: new Prisma.Decimal(120000),
        payments: [payment('cash_on_delivery', 'pending')],
      },
    ],
    ['crédito sin pagos', { remaining_balance: new Prisma.Decimal(120000), payments: [] }],
    ['pagado', { payments: [payment('wompi', 'succeeded')] }],
    ['datáfono con saldo vivo (lo cobra la ruta)', { remaining_balance: 50000 }],
    ['orden cancelada', { state: 'cancelled' }],
    ['sin pagos cargados', { payments: undefined }],
  ])('%s → 0', (_name, overrides) => {
    expect(resolveCardTerminalDue(order(overrides))).toBe(0);
  });

  it('sin orden → 0', () => {
    expect(resolveCardTerminalDue(null)).toBe(0);
  });
});

describe('resolveNoteCardTerminalDue', () => {
  it('una remisión parcial no muestra más que su propio valor', () => {
    expect(resolveNoteCardTerminalDue({ grand_total: 45000, order: order() })).toBe(45000);
  });

  it('una reposición de $0 anexada a la orden no cobra nada', () => {
    expect(resolveNoteCardTerminalDue({ grand_total: 0, order: order() })).toBe(0);
  });
});
