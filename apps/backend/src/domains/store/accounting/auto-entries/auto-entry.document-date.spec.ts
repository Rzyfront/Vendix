import { EventEmitter2 } from '@nestjs/event-emitter';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { AccountingEventsListener } from './accounting-events.listener';
import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1419 — como contador, quiero que cada gasto y cada nómina queden en su mes,
 * para cerrar sin ajustes a mano.
 */
describe('fecha de los asientos de gastos y nómina', () => {
  const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
  const EXPENSE = { expense_id: 7, organization_id: 1, store_id: 3, amount: 120000 };

  function build(opts: {
    approval?: object | null;
    run?: Record<string, unknown>;
    accrual_error?: Error;
    timezone?: string | null;
  } = {}) {
    const service = Object.create(AutoEntryService.prototype);
    const run = {
      id: 50, payroll_number: 'NOM-1', accounting_entity_id: 10, accounting_entry_id: 900,
      period_end: day('2026-11-30'), payment_date: null, ...opts.run,
    };
    const db = {
      // Nunca cambió de modo fiscal: un solo libro.
      fiscal_scope_audit_log: { findFirst: jest.fn().mockResolvedValue(null) },
      stores: { findUnique: jest.fn().mockResolvedValue({ timezone: opts.timezone ?? null }) },
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(opts.approval ?? null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      payroll_runs: { findFirst: jest.fn().mockResolvedValue(run) },
      accounting_entry_failures: {
        findMany: jest.fn().mockResolvedValue(
          opts.accrual_error ? [{ source_type: 'payroll.approved', source_id: 50, event_payload: {} }] : [],
        ),
      },
    };
    const tx = { ...db, $executeRaw: jest.fn() };
    const line = { account_code: '1', debit_amount: 1, credit_amount: 0 };
    Object.assign(service, {
      prisma: { withoutScope: () => db, $transaction: (work: (t: object) => unknown) => work(tx) },
      logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
      store_tz_cache: new Map(),
      entry_failure_service: { recordFailure: jest.fn() },
      expenseCategoryAccountCode: jest.fn().mockResolvedValue(null),
      expenseApprovalLedger: jest.fn().mockResolvedValue(new Map()),
      reversalLines: jest.fn().mockResolvedValue([line]),
      resolveEntityOrMappingLine: jest.fn().mockResolvedValue(line),
      resolveAccountLine: jest.fn().mockResolvedValue(line),
      loadPayrollAccrualItems: jest.fn().mockResolvedValue([
        { net_pay: 1000, deductions: {}, employer_costs: {} },
      ]),
      buildPayrollAccrualLinesForItem: jest.fn().mockResolvedValue([line, line]),
      createAutoEntry: jest.fn(async (entry: object) => entry),
      postAutoEntry: jest.fn(async (entry: object) => {
        if (opts.accrual_error) throw opts.accrual_error;
        return entry;
      }),
    });
    const dated = () => service.createAutoEntry.mock.calls.at(-1)[0].entry_date;
    return { service, db, dated };
  }

  /** El aviso pasa por el oyente real, que arma los datos campo por campo. */
  async function announce(service: AutoEntryService, event: string, payload: object) {
    const listener = Object.create(AccountingEventsListener.prototype);
    Object.assign(listener, {
      logger: { log: jest.fn(), error: jest.fn() },
      auto_entry_service: service,
      isFlowEnabled: jest.fn().mockResolvedValue(true),
    });
    const handlers: Record<string, string> = {
      'expense.approved': 'handleExpenseApproved',
      'expense.paid': 'handleExpensePaid',
      'expense.refunded': 'handleExpenseRefunded',
      'expense.cancelled': 'handleExpenseCancelled',
    };
    const events = new EventEmitter2();
    events.on(event, (data) => listener[handlers[event]](data));
    await events.emitAsync(event, payload);
    expect(listener.logger.error).not.toHaveBeenCalled();
  }

  describe('gastos', () => {
    it('aprobado: la fecha del gasto, sin correrla al día anterior', async () => {
      const { service, dated } = build();
      await announce(service, 'expense.approved', { ...EXPENSE, expense_date: day('2026-11-01') });
      expect(dated()).toEqual(day('2026-11-01'));
    });

    it('pagado a las 9 p. m. del 30 en Colombia: queda el 30, no el 1', async () => {
      const { service, dated } = build();
      await announce(service, 'expense.paid', {
        ...EXPENSE, paid_at: new Date('2026-12-01T02:00:00.000Z'),
      });
      expect(dated()).toEqual(day('2026-11-30'));
    });

    it('devuelto: el día en que devolvieron el dinero', async () => {
      const { service, dated } = build();
      await announce(service, 'expense.refunded', {
        ...EXPENSE, refunded_at: new Date('2026-12-15T15:00:00.000Z'),
      });
      expect(dated()).toEqual(day('2026-12-15'));
    });

    const cancelled = { ...EXPENSE, expense_date: day('2026-11-20') };
    it('anulado: el mismo día de su aprobación, para que el mes quede en cero', async () => {
      const { service, dated } = build({
        approval: { entry_date: day('2026-11-20'), fiscal_period: { status: 'open' } },
      });
      await announce(service, 'expense.cancelled', cancelled);
      expect(dated()).toEqual(day('2026-11-20'));
    });

    it('anulado con ese mes ya cerrado: con la fecha de hoy', async () => {
      const { service, dated } = build({
        approval: { entry_date: day('2026-11-20'), fiscal_period: { status: 'closed' } },
      });
      jest.useFakeTimers().setSystemTime(new Date('2026-12-16T02:00:00.000Z'));
      try {
        await announce(service, 'expense.cancelled', cancelled);
      } finally {
        jest.useRealTimers();
      }
      // Queda escrita: si espera en la bandeja, no toma la del reintento.
      expect(dated()).toEqual(day('2026-12-15'));
    });

    it('anulado sin asiento de aprobación: la fecha que aquel tendría', async () => {
      const { service, dated } = build({ approval: null });
      await announce(service, 'expense.cancelled', cancelled);
      expect(dated()).toEqual(day('2026-11-20'));
    });

    it('un documento de la plataforma, que no trae fecha, sigue como hoy', async () => {
      const { service, dated } = build();
      await announce(service, 'expense.approved', EXPENSE);
      expect(dated()).toBeUndefined();
    });
  });

  describe('nómina', () => {
    it('la aprobada queda el último día de su período', async () => {
      const { service } = build({ run: { accounting_entry_id: null } });
      await service.onPayrollApproved({ payroll_run_id: 50, organization_id: 1, store_id: 3 });
      expect(service.postAutoEntry.mock.calls[0][0]).toMatchObject({
        source_type: 'payroll.approved', entry_date: day('2026-11-30'),
      });
    });

    it('si se canceló antes de contabilizarla, no entra', async () => {
      const { service } = build({ run: { accounting_entry_id: null, status: 'cancelled' } });
      await service.onPayrollApproved({ payroll_run_id: 50, organization_id: 1, store_id: 3 });
      expect(service.postAutoEntry).not.toHaveBeenCalled();
      expect(service.entry_failure_service.recordFailure).not.toHaveBeenCalled();
    });

    it('el pago queda el día en que se pagó, en hora de Colombia', async () => {
      const { service, dated } = build({ run: { payment_date: new Date('2026-12-06T03:30:00.000Z') } });
      expect(await service.onPayrollPaid({ payroll_run_id: 50, organization_id: 1, store_id: 3 }))
        .toMatchObject({ created: 1, failed: 0 });
      expect(dated()).toEqual(day('2026-12-05'));
    });

    it.each([
      ['el mes cerrado', new VendixHttpException(ErrorCodes.FISCAL_PERIOD_CLOSED, 'noviembre está cerrado')],
      ['otra falla', new Error('Subcuenta PUC ausente')],
    ])('con la causación en la bandeja por %s, el pago tampoco se pierde: la espera ahí', async (_cause, closed) => {
      const { service } = build({
        run: { accounting_entry_id: null, payment_date: new Date('2026-12-05T15:00:00.000Z') },
        accrual_error: closed,
      });
      const result = await service.onPayrollPaid({ payroll_run_id: 50, organization_id: 1, store_id: 3 });
      expect(result).toMatchObject({ created: 0, failed: 1 });
      expect(service.createAutoEntry).not.toHaveBeenCalled();
      expect(service.entry_failure_service.recordFailure.mock.calls).toEqual([
        [expect.objectContaining({ source_type: 'payroll.approved', entry_date: day('2026-11-30') }), closed],
        [
          expect.objectContaining({ source_type: 'payroll.paid', entry_date: day('2026-12-05') }),
          expect.objectContaining({ message: expect.stringMatching(/^WAITS_FOR_ENTRY: espera a la causación de la nómina/) }),
        ],
      ]);
    });

    it('la liquidación de un retiro sigue quedando el día en que se aprueba', async () => {
      const { service, dated } = build();
      service.getProvisionAvailableBalance = jest.fn().mockResolvedValue(0);
      const listener = Object.create(AccountingEventsListener.prototype);
      Object.assign(listener, {
        logger: { log: jest.fn(), error: jest.fn() },
        auto_entry_service: service,
        isFlowEnabled: jest.fn().mockResolvedValue(true),
      });
      await listener.handleSettlementApproved({
        settlement_id: 80, organization_id: 1, store_id: 3, severance: 1000,
        termination_date: day('2026-11-30'),
        approved_at: new Date('2026-12-16T02:00:00.000Z'),
      });
      expect(listener.logger.error).not.toHaveBeenCalled();
      // Ni el mes del retiro ni el día en UTC: el de la aprobación en la tienda.
      expect(service.createAutoEntry).toHaveBeenCalledTimes(1);
      expect(dated()).toEqual(day('2026-12-15'));
    });
  });
});
