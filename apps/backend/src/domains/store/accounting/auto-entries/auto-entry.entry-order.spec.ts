import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { AccountingEventsListener } from './accounting-events.listener';
import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { AutoEntryService } from './auto-entry.service';
import { AccountingEntryRetryProcessor } from './processors/accounting-entry-retry.processor';

/**
 * QUI-1419 — como contador, quiero que un gasto de un mes cerrado no deje solo su pago en
 * los libros, para que caja, «por pagar» y el gasto cuadren siempre. Servicio, bandeja y
 * reintento reales sobre una base en memoria.
 */
describe('orden de los asientos de un mismo documento', () => {
  const ORG = 1;
  const EXPENSE = { expense_id: 7, organization_id: ORG, store_id: 3, amount: 100000 };
  const NOV = new Date('2026-11-28T00:00:00.000Z');
  const DEC = new Date('2026-12-25T15:00:00.000Z');

  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, want]: [string, any]) => {
      if (key === 'NOT') return ![want].flat().some((w) => matches(row, w));
      if (key === 'OR') return want.some((w: any) => matches(row, w));
      if (want === undefined) return true;
      if (want === null || typeof want !== 'object') return (row[key] ?? null) === want;
      if ('in' in want) return want.in.includes(row[key]);
      if ('not' in want) return row[key] !== want.not;
      if ('startsWith' in want) return String(row[key]).startsWith(want.startsWith);
      return true;
    });
  const table = (rows: any[]) => ({
    findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
    findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
    findUnique: jest.fn(async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null),
    create: jest.fn(async ({ data }: any) => {
      // La base guarda el asiento como JSON: las fechas vuelven como texto.
      const row = { id: rows.length + 1, resolved_at: null, ...JSON.parse(JSON.stringify(data)) };
      rows.push(row);
      return row;
    }),
    update: jest.fn(async ({ where, data: { attempt_count: _n, ...data } }: any) =>
      Object.assign(rows.find((r) => r.id === where.id), data),
    ),
    updateMany: jest.fn(async ({ where, data }: any) =>
      rows.filter((r) => matches(r, where)).forEach((r) => Object.assign(r, data)),
    ),
  });

  function build() {
    const entries: any[] = [];
    const tray: any[] = [];
    const jobs: number[] = [];
    const expense: any = { id: 7, organization_id: ORG, store_id: 3, state: 'approved', amount: 100000, expense_date: NOV, payment_source: null, bank_account_id: null };
    const payroll: any = { id: 50, organization_id: ORG, status: 'approved', period_end: NOV, payment_date: DEC };
    const state = { closed: true, closed_for: [] as string[], cause: "Fiscal period '2026-11' is closed; auto-entry rejected." };
    const db = {
      // Nunca cambió de modo fiscal: un solo libro.
      fiscal_scope_audit_log: { findFirst: jest.fn().mockResolvedValue(null) },
      accounting_entries: table(entries),
      accounting_entry_failures: table(tray),
      accounting_entry_lines: {
        findMany: jest.fn(async ({ where }: any) =>
          entries
            .filter((e) => e.source_type === where.entry.source_type && e.source_id === where.entry.source_id)
            .flatMap((e) => e.lines)
            .filter((l: any) => ('debit_amount' in where ? l.debit_amount > 0 : l.credit_amount > 0))
            .map((l: any) => ({ ...l, account: { code: l.account_code } })),
        ),
      },
      expenses: table([expense]),
      payroll_runs: table([payroll]),
      refunds: table([{ id: 31, order_id: 8, refund_items: [] }]),
      order_items: table([{ id: 31, order_id: 8 }]),
      refund_items: table([{ id: 1, refund_id: 31, order_item_id: 31, inventory_action: 'restock' }]),
      order_return_decisions: table([{ id: 5, order_id: 8, order_item_id: 31 }]),
      dispatch_notes: table([
        { id: 5, order_id: 8, subtype: 'customer_return', related_dispatch_id: null, dispatch_note_items: [] },
      ]),
      production_orders: table([]),
      order_events: table([{ id: 31, order_id: 8, event_type: 'item_cancelled' }]),
    };
    const prisma = {
      withoutScope: () => db,
      $transaction: (work: (tx: object) => unknown) => work({ ...db, $executeRaw: jest.fn() }),
    } as any;
    const failures = new AccountingEntryFailureService(prisma, {
      add: jest.fn(async (_name: string, data: any) => void jobs.push(data.failure_id)),
    } as any);
    const service: any = Object.create(AutoEntryService.prototype);
    Object.assign(service, {
      prisma,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      entry_failure_service: failures,
      errors_in_tray: new WeakSet(),
      order_return_slots: 4,
      order_return_queue: [],
      store_tz_cache: new Map([[3, 'America/Bogota']]),
      getProvisionAvailableBalance: jest.fn().mockResolvedValue(0),
      expenseCategoryAccountCode: jest.fn().mockResolvedValue(null),
      resolveEntityOrMappingLine: jest.fn(async (p: any) => ({
        account_code: p.mapping_key === 'expense.approved.expense' ? 'gasto-tienda' : 'gasto-general',
        debit_amount: p.debit_amount, credit_amount: p.credit_amount, mapping: {},
      })),
      resolveAccountLine: jest.fn(async (_o: number, key: string, _d: string, debit_amount: number, credit_amount: number) => ({
        account_code: key.endsWith('accounts_payable') ? 'por-pagar' : key.endsWith('expense') ? 'gasto-tienda' : 'caja',
        debit_amount, credit_amount, mapping: {},
      })),
      postAutoEntry: jest.fn(async (event: any) => {
        if (state.closed && (event.source_type.endsWith('.approved') || state.closed_for.includes(event.source_type))) throw new VendixHttpException(ErrorCodes.FISCAL_PERIOD_CLOSED, state.cause);
        const found = entries.find((e) => e.source_type === event.source_type && e.source_id === event.source_id);
        if (found) return found;
        // Como el servicio real: sin fecha propia, toma la del día en que entra.
        const entry_date = event.entry_date ?? (await service.resolveEntryDate(event.store_id));
        const entry = { ...event, entry_date, id: entries.length + 1, status: 'posted', fiscal_period: { status: 'open' }, lines: event.lines.filter(Boolean) };
        entries.push(entry);
        return entry;
      }),
    });
    const processor = new AccountingEntryRetryProcessor(service, failures, {} as any, {} as any);
    const retry = (type: string) =>
      processor.process({ data: { failure_id: tray.find((r) => r.source_type === type && !r.resolved_at).id } } as any);
    const drain = async () => {
      while (jobs.length) await processor.process({ data: { failure_id: jobs.shift() } } as any);
    };
    const quiet = (work: Promise<unknown>) => work.catch(() => undefined);
    const balances = () => {
      const out: Record<string, number> = {};
      for (const l of entries.flatMap((e) => e.lines))
        out[l.account_code] = (out[l.account_code] ?? 0) + l.debit_amount - l.credit_amount;
      return out;
    };
    const posted = () => entries.map((e) => e.source_type);
    const waiting = () => tray.filter((r) => !r.resolved_at).map((r) => r.source_type);
    return { service, state, expense, payroll, entries, tray, jobs, retry, drain, quiet, balances, posted, waiting };
  }

  const approve = (k: any) => k.quiet(k.service.onExpenseApproved({ ...EXPENSE, expense_date: NOV }));
  const pay = (k: any) => k.quiet(k.service.onExpensePaid({ ...EXPENSE, paid_at: DEC }));

  it('mes cerrado: el pago espera y no sale dinero de caja sin el gasto', async () => {
    const k = build();
    await approve(k);
    await pay(k);
    expect(k.posted()).toEqual([]);
    expect(k.waiting()).toEqual(['expense.approved', 'expense.paid']);
    expect(k.jobs).toEqual([]);
  });

  it('reintentar primero el pago no lo mete solo', async () => {
    const k = build();
    await approve(k);
    await pay(k);
    k.state.closed = false;
    await k.retry('expense.paid');
    expect(k.posted()).toEqual([]);
    expect(k.waiting()).toContain('expense.paid');
  });

  it('reabierto el mes, al reintentar la aprobación entra también el pago', async () => {
    const k = build();
    await approve(k);
    await pay(k);
    k.state.closed = false;
    await k.retry('expense.approved');
    await k.drain();
    expect(k.posted()).toEqual(['expense.approved', 'expense.paid']);
    expect(k.waiting()).toEqual([]);
    expect(k.balances()).toEqual({ 'gasto-tienda': 100000, 'por-pagar': 0, caja: -100000 });
  });

  it('el reintegro también espera, y todo queda en cero en las mismas cuentas', async () => {
    const k = build();
    await approve(k);
    await pay(k);
    await k.quiet(k.service.onExpenseRefunded({ ...EXPENSE, refunded_at: DEC }));
    expect(k.posted()).toEqual([]);
    k.state.closed = false;
    await k.retry('expense.approved');
    await k.drain();
    expect(k.posted()).toEqual(['expense.approved', 'expense.paid', 'expense.refunded']);
    expect(k.waiting()).toEqual([]);
    expect(Object.values(k.balances()).every((v) => v === 0)).toBe(true);
  });

  it('anular un gasto que nunca entró lo retira de la bandeja, sin asientos', async () => {
    const k = build();
    await approve(k);
    k.expense.state = 'cancelled';
    expect(await k.service.onExpenseCancelled({ ...EXPENSE, expense_date: NOV })).toBeNull();
    expect(k.waiting()).toEqual([]);
    expect(k.posted()).toEqual([]);
  });

  it('anulado mientras se reintentaba: la aprobación entra y se reversa', async () => {
    const k = build();
    await approve(k);
    k.state.closed = false;
    k.expense.state = 'cancelled';
    await k.retry('expense.approved');
    expect(k.posted()).toEqual(['expense.approved', 'expense.cancelled']);
    expect(Object.values(k.balances()).every((v) => v === 0)).toBe(true);
  });

  it('con la aprobación en los libros, el pago entra como siempre', async () => {
    const k = build();
    k.state.closed = false;
    await approve(k);
    await pay(k);
    expect(k.posted()).toEqual(['expense.approved', 'expense.paid']);
    expect(k.waiting()).toEqual([]);
  });

  it('nómina: reintentar el pago antes que la causación no lo mete solo', async () => {
    const k = build();
    const event = (source_type: string) => ({ source_type, source_id: 50, organization_id: ORG, store_id: 3, description: '', lines: [] });
    const failure = (id: number, source_type: string, error_message: string) => ({
      id, source_type, source_id: 50, organization_id: ORG, resolved_at: null, error_message, event_payload: event(source_type),
    });
    k.tray.push(
      failure(1, 'payroll.approved', k.state.cause),
      failure(2, 'payroll.paid', 'WAITS_FOR_ENTRY: FISCAL_PERIOD_CLOSED: espera'),
    );
    k.state.closed = false;
    await k.retry('payroll.paid');
    expect(k.posted()).toEqual([]);
    await k.retry('payroll.approved');
    await k.drain();
    expect(k.posted()).toEqual(['payroll.approved', 'payroll.paid']);
  });

  it.each(['cancelled', 'calculated', 'draft'])(
    'nómina «%s» mientras su asiento esperaba: al reabrir el mes y reintentar no entra nada',
    async (status) => {
      const k = build();
      const event_payload = { source_type: 'payroll.approved', source_id: 50, organization_id: ORG, store_id: 3, description: '', lines: [] };
      k.tray.push({
        id: 1, source_type: 'payroll.approved', source_id: 50, organization_id: ORG, resolved_at: null,
        error_message: k.state.cause, event_payload,
      });
      k.payroll.status = status;
      k.state.closed = false;
      await k.retry('payroll.approved');
      expect(k.posted()).toEqual([]);
      expect(k.waiting()).toEqual([]);

      // Un reintento que ya iba en camino cuando la fila se cerró tampoco la mete.
      k.payroll.status = 'approved';
      expect(await k.service.postRetriedPayrollAccrual(event_payload)).toBeNull();
      expect(k.posted()).toEqual([]);
    },
  );

  it.each(['refund.restocked', 'order_item.restocked', 'order_item.restocked_units'])('%s: reintentar no salta la comprobación del costo de la venta', async (type) => {
    const k = build();
    k.tray.push({
      id: 1, source_type: type, source_id: 31, organization_id: ORG, resolved_at: null,
      error_message: 'SKIPPED_SALE_COST_NOT_BOOKED: x',
      event_payload: { source_type: type, source_id: 31, organization_id: ORG, lines: [] },
    });
    await k.retry(type);
    expect(k.posted()).toEqual([]);
    expect(k.waiting()).toEqual([type]);
    expect(k.tray[0].error_message).toMatch(/^SKIPPED_SALE_COST_NOT_BOOKED/);

    k.entries.push({ id: 90, source_type: 'order.completed', source_id: 8, organization_id: ORG, status: 'posted', total_debit: 40, lines: [] });
    await k.retry(type);
    expect(k.waiting()).toEqual([]);
  });

  /**
   * Como contador, quiero que el pago de una liquidación que esperó quede el día en que
   * salió la plata, para que el banco de cada mes cuadre.
   */
  describe('liquidación de retiro: cada asiento conserva su día al reintentarlo', () => {
    afterEach(() => jest.useRealTimers());

    const SETTLEMENT = {
      settlement_id: 80, settlement_number: 'LIQ-1', organization_id: ORG, store_id: 3, employee_name: 'Ana Prueba',
      severance: 1000, severance_interest: 0, bonus: 0, vacation: 0, pending_salary: 0, indemnification: 0,
      health_deduction: 0, pension_deduction: 0, net_settlement: 1000,
    };
    const at = (instant: string) => jest.setSystemTime(new Date(instant));
    const days = (k: any) =>
      Object.fromEntries(k.entries.map((e: any) => [e.source_type, e.entry_date.toISOString().slice(0, 10)]));

    /** Aprueba y paga por el oyente real, que copia los datos campo por campo. */
    async function settle(k: any, approved: string, paid: string) {
      const listener = Object.create(AccountingEventsListener.prototype);
      Object.assign(listener, {
        logger: { log: jest.fn(), error: jest.fn() },
        auto_entry_service: k.service,
        isFlowEnabled: jest.fn().mockResolvedValue(true),
      });
      at(approved);
      await listener.handleSettlementApproved({ ...SETTLEMENT, approved_at: new Date() });
      at(paid);
      await listener.handleSettlementPaid({ ...SETTLEMENT, paid_at: new Date() });
    }

    it.each([
      ['el mismo mes', '2026-12-10T15:00:00.000Z', '2026-12-12T15:00:00.000Z', '2026-12-20T15:00:00.000Z', '2026-12-10', '2026-12-12'],
      ['otro mes', '2026-12-28T15:00:00.000Z', '2026-12-30T15:00:00.000Z', '2027-01-05T15:00:00.000Z', '2026-12-28', '2026-12-30'],
      // 9 p. m. del 31 en Colombia ya es 1 de enero en UTC.
      ['la noche de fin de mes', '2026-12-31T15:00:00.000Z', '2027-01-01T02:00:00.000Z', '2027-01-05T15:00:00.000Z', '2026-12-31', '2026-12-31'],
    ])('reintento en %s', async (_case, approved, paid, retried, approved_day, paid_day) => {
      jest.useFakeTimers();
      const k = build();
      await settle(k, approved, paid);
      expect(k.posted()).toEqual([]);
      expect(k.waiting()).toEqual(['settlement.approved', 'settlement.paid']);

      at(retried);
      k.state.closed = false;
      await k.retry('settlement.approved');
      await k.drain();
      expect(k.waiting()).toEqual([]);
      expect(days(k)).toEqual({ 'settlement.approved': approved_day, 'settlement.paid': paid_day });
    });
  });

  /**
   * Como contador, quiero que el costo de lo que se movió quede en el mes en que se movió,
   * aunque su asiento haya esperado, para que inventario y costo de cada mes cuadren.
   */
  describe('costo de mercancía que esperó: conserva el día en que se movió', () => {
    // 30 de noviembre, 9 p. m. en Colombia.
    const occurred_at = new Date('2026-12-01T02:00:00.000Z');
    const DECISION = { decision_id: 5, order_number: 'V-1', organization_id: ORG, store_id: 3, total_cost: 40, occurred_at };
    const NOTE = {
      dispatch_note_id: 5, dispatch_number: 'REM-5', organization_id: ORG, store_id: 3,
      direction: 'inbound', subtype: 'customer_return', total_cost: 40, occurred_at,
    };
    afterEach(() => jest.useRealTimers());

    it.each([
      ['return_decision.delivered', 'handleReturnDecisionCost', { ...DECISION, movement: 'delivered' }],
      ['return_decision.returned', 'handleReturnDecisionCost', { ...DECISION, movement: 'returned' }],
      ['dispatch_note.received', 'handleDispatchNoteReceived', NOTE],
      ['dispatch_note.void', 'handleDispatchNoteVoid', NOTE],
    ])('%s: se reintenta otro mes y entra con su fecha', async (type, handler, event) => {
      jest.useFakeTimers().setSystemTime(occurred_at);
      const k = build();
      k.state.closed_for = [type];
      // La venta sí cargó su costo.
      k.entries.push({ id: 90, source_type: 'order.completed', source_id: 8, organization_id: ORG, status: 'posted', total_debit: 40, lines: [] });
      // Anular una devolución deshace lo que cargó su recepción.
      if (type === 'dispatch_note.void') {
        k.entries.push({ id: 91, source_type: 'dispatch_note.received', source_id: 5, organization_id: ORG, status: 'posted', total_debit: 40, lines: [] });
      }
      const before = k.posted();
      const listener = Object.create(AccountingEventsListener.prototype);
      Object.assign(listener, {
        logger: { log: jest.fn(), error: jest.fn() },
        auto_entry_service: k.service,
        isFlowEnabled: jest.fn().mockResolvedValue(true),
      });
      // `createAutoEntry` real: el que falla queda en la bandeja.
      await listener[handler](event);
      expect(k.posted()).toEqual(before);
      expect(k.waiting()).toEqual([type]);

      jest.setSystemTime(new Date('2027-01-05T15:00:00.000Z'));
      k.state.closed = false;
      await k.retry(type);
      expect(k.waiting()).toEqual([]);
      expect(k.entries.slice(before.length).map((e: any) => [e.source_type, e.entry_date])).toEqual([
        [type, new Date('2026-11-30T00:00:00.000Z')],
      ]);
    });
  });

  describe('lo que esperaba desde antes de guardar su fecha la toma de su documento', () => {
    const waitingRow = (source_type: string, source_id: number, extra: object = {}) => ({
      id: 1, source_type, source_id, organization_id: ORG, resolved_at: null, error_message: 'falla vieja',
      event_payload: { source_type, source_id, organization_id: ORG, store_id: 3, description: '', lines: [], ...extra },
    });

    it.each([
      ['expense.approved', 7, '2026-11-28'],
      ['expense.paid', 7, '2026-12-24'],
      ['payroll.approved', 50, '2026-11-28'],
      ['payroll.paid', 50, '2026-12-24'],
    ])('%s', async (type, id, day) => {
      const k = build();
      k.state.closed = false;
      // 9 p. m. del 24 en Colombia ya es 25 en UTC.
      k.expense.paid_at = k.payroll.payment_date = new Date('2026-12-25T02:00:00.000Z');
      k.tray.push(waitingRow(type, id));
      const stored = JSON.stringify(k.tray[0].event_payload);
      await k.retry(type);
      expect(k.entries[0].entry_date).toEqual(new Date(`${day}T00:00:00.000Z`));
      expect(k.waiting()).toEqual([]);
      expect(JSON.stringify(k.tray[0].event_payload)).toBe(stored);
    });

    it('la fecha ya guardada manda', async () => {
      const k = build();
      const dated = { ...waitingRow('expense.paid', 7).event_payload, entry_date: NOV };
      expect(await k.service.withDocumentDate(dated)).toBe(dated);
    });

    it('un documento de la plataforma o de otra tienda no toma la fecha de un gasto ajeno', async () => {
      const k = build();
      for (const extra of [
        { expense_kind: 'vendor_support_document' },
        { store_id: undefined },
        { store_id: 99 },
      ]) {
        const event = waitingRow('expense.approved', 7, extra).event_payload;
        expect((await k.service.withDocumentDate(event)).entry_date).toBeUndefined();
      }
    });
  });
});
