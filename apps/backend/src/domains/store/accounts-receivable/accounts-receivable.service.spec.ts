import { AccountsReceivableService } from './accounts-receivable.service';

/**
 * u3-12 — una CxC que el Importador deshizo queda «Cancelada»: ni se cobra ni
 * se castiga. Y el documento puede traer su propia fecha.
 */
describe('AccountsReceivableService — cuentas canceladas y fecha del documento (u3-12)', () => {
  const cancelled = {
    id: 1, organization_id: 1, store_id: 70, customer_id: 9, source_type: 'import_opening_receivable', source_id: 4,
    status: 'cancelled', original_amount: 500, paid_amount: 0, cancelled_amount: 500, balance: 0, notes: null,
  };

  const setup = () => {
    const emit = jest.fn();
    const tx = {
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      accounts_receivable: { findFirst: jest.fn().mockResolvedValue(cancelled), update: jest.fn() },
      ar_payments: { create: jest.fn() },
    };
    const service = new AccountsReceivableService(
      {
        accounts_receivable: { findFirst: jest.fn().mockResolvedValue(cancelled) },
        $transaction: (run: (client: unknown) => unknown) => run(tx),
      } as any,
      { emit } as any,
      { recordModuleCashMovement: jest.fn() } as any,
      { assertSessionForSales: jest.fn() } as any,
    );
    return { service, tx, emit };
  };

  it('castigar una cancelada se rechaza y no emite `ar.written_off`', async () => {
    const { service, tx, emit } = setup();
    await expect(service.writeOff(1, 5)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('cuenta cancelada') });
    expect(tx.accounts_receivable.update).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('cobrar una cancelada se rechaza y no emite `ar.payment_registered`', async () => {
    const { service, tx, emit } = setup();
    await expect(service.registerPayment(1, { amount: 10, payment_method: 'transfer' } as any, 5)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('cuenta cancelada'),
    });
    expect(tx.ar_payments.create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  const data = { customer_id: 9, source_type: 'x', source_id: 1, original_amount: 100, organization_id: 1, store_id: 70 };
  const withClient = (create: jest.Mock) =>
    new AccountsReceivableService({ accounts_receivable: { create } } as any, { emit: jest.fn() } as any, {} as any, {} as any);

  it('`createFromEvent` sin fecha ni transacción escribe como siempre, con la fecha de hoy', async () => {
    const create = jest.fn().mockResolvedValue({ id: 1 });
    await withClient(create).createFromEvent(data);
    const written = create.mock.calls[0][0].data;
    expect(Math.abs(written.issue_date.getTime() - Date.now())).toBeLessThan(5_000);
    expect(written).toMatchObject({ original_amount: 100, balance: 100, paid_amount: 0, status: 'open' });
  });

  it('con fecha y transacción usa las dos', async () => {
    const own = jest.fn();
    const create = jest.fn().mockResolvedValue({ id: 1 });
    const issue_date = new Date('2026-10-01');
    await withClient(own).createFromEvent({ ...data, issue_date }, { accounts_receivable: { create } } as any);
    expect(own).not.toHaveBeenCalled();
    expect(create.mock.calls[0][0].data.issue_date).toBe(issue_date);
  });
});
