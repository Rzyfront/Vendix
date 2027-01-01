import {
  dueAfterDays,
  refreshInstallmentDueDate,
  storedPurchaseDueRule,
} from './ap-due-date.util';

/**
 * QUI-1453 — como dueño, elijo cuándo vence una compra a cuotas para que Cuentas
 * por Pagar me avise según lo que acordé con mi proveedor.
 */
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const NOW = new Date('2027-01-10T15:00:00.000Z');

const cuota = (date: string, over: Record<string, unknown> = {}) => ({
  scheduled_date: day(date),
  amount: 300_000,
  paid_amount: 0,
  status: 'scheduled',
  ...over,
});

function build(
  installments: ReturnType<typeof cuota>[],
  account: Record<string, unknown> = {},
) {
  const row = {
    source_type: 'purchase_order',
    source_id: 7,
    issue_date: day('2027-01-05'),
    due_date: day('2027-02-04'),
    status: 'open',
    days_overdue: 0,
    paid_amount: 0,
    balance: 900_000,
    ...account,
  };
  const tx = {
    accounts_payable: {
      findUnique: jest.fn(async () => ({ ...row })),
      update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
    },
    ap_payment_schedules: { findMany: jest.fn(async () => installments) },
    purchase_order_payment_schedules: { findMany: jest.fn(async () => []) },
  };
  const refresh = (
    payment_due_rule: string | null,
    extra: { payment_due_date?: Date | null; payment_due_days?: number } = {},
  ) =>
    refreshInstallmentDueDate(
      tx,
      60,
      { payment_due_date: null, payment_due_rule, ...extra },
      NOW,
    );
  return { tx, row, refresh };
}

const TRES = [cuota('2027-01-20'), cuota('2027-02-20'), cuota('2027-03-20')];

describe('refreshInstallmentDueDate', () => {
  it('«próxima cuota»: la primera que falta; pagada, la segunda', async () => {
    const a = build(TRES);
    await a.refresh('next_installment');
    expect(a.row.due_date).toEqual(day('2027-01-20'));

    const b = build([cuota('2027-01-20', { status: 'processed', paid_amount: 300_000 }), ...TRES.slice(1)]);
    await b.refresh('next_installment');
    expect(b.row.due_date).toEqual(day('2027-02-20'));
  });

  it('un pago parcial deja la misma cuota pendiente', async () => {
    const { row, refresh } = build([cuota('2027-01-20', { paid_amount: 100_000 }), ...TRES.slice(1)]);
    await refresh('next_installment');
    expect(row.due_date).toEqual(day('2027-01-20'));
  });

  it('«última cuota» y «a los días» desde que nace la deuda', async () => {
    const a = build(TRES);
    await a.refresh('last_installment');
    expect(a.row.due_date).toEqual(day('2027-03-20'));

    const b = build(TRES);
    await b.refresh('days', { payment_due_days: 45 });
    expect(b.row.due_date).toEqual(dueAfterDays(day('2027-01-05'), 45));
  });

  it.each([
    ['solo llegó mercancía por la primera', 300_000, '2027-01-20'],
    ['llegó parte de la segunda', 450_000, '2027-02-20'],
    ['llegó todo', 900_000, '2027-03-20'],
  ])('«última cuota» es la última que de verdad se debe: %s', async (_name, balance, due) => {
    const { row, refresh } = build(TRES, { balance });
    await refresh('last_installment');
    expect(row.due_date).toEqual(day(due));
  });

  it('solo escribe la fecha y si está vencida, nunca un saldo; repetirla no escribe', async () => {
    const { tx, refresh } = build(TRES);
    await refresh('next_installment');
    expect(Object.keys(tx.accounts_payable.update.mock.calls[0][0].data).sort()).toEqual([
      'days_overdue',
      'due_date',
      'status',
    ]);
    expect(await refresh('next_installment')).toBeNull();
    expect(tx.accounts_payable.update).toHaveBeenCalledTimes(1);
  });

  it('una cuota pasada deja la cuenta vencida; al pasar a la siguiente vuelve a estar al día', async () => {
    const late = build([cuota('2027-01-07'), ...TRES.slice(1)]);
    await late.refresh('next_installment');
    expect(late.row).toMatchObject({ status: 'overdue', days_overdue: 3 });

    const back = build(
      [cuota('2027-01-07', { status: 'processed', paid_amount: 300_000 }), ...TRES.slice(1)],
      { status: 'overdue', days_overdue: 3, paid_amount: 300_000, due_date: day('2027-01-07') },
    );
    await back.refresh('next_installment');
    expect(back.row).toMatchObject({
      status: 'partial',
      days_overdue: 0,
      due_date: day('2027-02-20'),
    });
  });

  it.each([
    ['la compra no guarda regla', TRES, {}, null, {}],
    ['hay una fecha escogida a mano', TRES, {}, 'next_installment', { payment_due_date: day('2027-06-01') }],
    ['la compra no tiene cuotas', [], {}, 'days', { payment_due_days: 45 }],
    ['la cuenta es de cartera de apertura, con el número de otra compra', TRES, { source_type: 'import_opening_payable' }, 'next_installment', {}],
    ['la cuenta ya está pagada', TRES, { status: 'paid' }, 'next_installment', {}],
    ['la cuenta se castigó', TRES, { status: 'written_off' }, 'next_installment', {}],
    ['se cancelaron todas las cuotas', TRES.map((s) => ({ ...s, status: 'cancelled' })), {}, 'next_installment', {}],
  ])('no cambia nada si %s', async (_name, installments, account, rule, extra) => {
    const { tx, refresh } = build(installments, account);
    expect(await refresh(rule, extra)).toBeNull();
    expect(tx.accounts_payable.update).not.toHaveBeenCalled();
  });
});

describe('storedPurchaseDueRule', () => {
  it('sin elegir nada no hay regla; lo guardado se lee tal cual', () => {
    expect(storedPurchaseDueRule({})).toBeNull();
    expect(storedPurchaseDueRule({ purchases: { due_rule: 'otra' } })).toBeNull();
    expect(storedPurchaseDueRule({ purchases: { due_rule: 'days', due_days: 45 } })).toEqual({
      rule: 'days',
      days: 45,
    });
  });
});
