import { AutoEntryService } from './auto-entry.service';
import { AccountingEventsListener } from './accounting-events.listener';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * QUI-1399 — Como dueño, quiero que la cuenta del empleado suba al entregarle un
 * anticipo y baje al descontarlo, para que la contabilidad cuadre.
 */
describe('AutoEntryService · anticipos a empleados (QUI-1399)', () => {
  const ADVANCES = DEFAULT_ACCOUNT_MAPPINGS['payroll.approved.advance_deduction'].code;
  const CASH = DEFAULT_ACCOUNT_MAPPINGS['payment.received.cash'].code;
  const event = {
    advance_id: 3,
    advance_number: 'ADV-2026-00003',
    organization_id: 1,
    store_id: 2,
    amount: 300_000,
    employee: { id: 7, name: 'Ana Pérez', tax_id: '123' },
  };

  /** Libro en memoria: lo asentado se puede volver a leer, como en la base. */
  const build = (
    opts: { fail_delivery?: boolean; bank_code?: string; closed?: boolean; accounting_off?: boolean } = {},
  ) => {
    const posted: any[] = [];
    let failure: any = null;
    const skips: any[] = [];
    const prisma: any = {
      withoutScope: () => ({
        accounting_entries: {
          findFirst: jest.fn(async ({ where }: any) => {
            const entry = posted.find(
              (e) => e.source_type === where.source_type && e.source_id === where.source_id,
            );
            return entry
              ? {
                  store_id: entry.store_id,
                  accounting_entity_id: 10,
                  accounting_entry_lines: entry.lines.map((l: any) => ({
                    debit_amount: l.debit_amount,
                    account: { code: l.account_code },
                  })),
                }
              : null;
          }),
        },
        accounting_entry_failures: { findFirst: jest.fn(async () => failure) },
        fiscal_periods: {
          findFirst: jest.fn(async () => (opts.closed ? { id: 1, name: '2026-10' } : null)),
        },
        fiscal_close_sessions: { findFirst: jest.fn(async () => null) },
      }),
    };
    const resolve = jest.fn(async (_org: number, key: string) => {
      const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
      return code ? { account_code: code, origin: 'system', source: 'default' } : null;
    });
    const service = new AutoEntryService(
      prisma,
      { resolveForPosting: resolve, configuredMapping: resolve } as any,
      {} as any,
      { isSubflowEnabled: jest.fn(async () => true) } as any,
      {
        recordFailure: jest.fn(async (e: any) => {
          failure = { store_id: e.store_id, event_payload: JSON.parse(JSON.stringify(e)) };
        }),
        recordSkip: jest.fn(async (skip: any) => {
          skips.push(skip);
        }),
      } as any,
    );
    jest
      .spyOn(service as any, 'resolveBankAccountChartCode')
      .mockResolvedValue(opts.bank_code ?? null);
    jest.spyOn(service, 'createAutoEntry').mockImplementation(async (e: any) => {
      if (opts.fail_delivery && e.source_type === 'employee_advance.delivered') {
        failure = { store_id: e.store_id, event_payload: JSON.parse(JSON.stringify(e)) };
        throw new Error('sin periodo');
      }
      if (opts.accounting_off) {
        // Lo que deja `recordSkip`: el asiento armado y la causa de la omisión.
        failure = {
          store_id: e.store_id,
          event_payload: { ...JSON.parse(JSON.stringify(e)), skip_cause: 'SKIPPED_AREA_INACTIVE' },
        };
        return null;
      }
      posted.push(e);
      return { id: posted.length } as any;
    });
    const balance = (code: string, extra: any[] = []) =>
      [...posted.flatMap((e) => e.lines), ...extra]
        .filter((l) => l?.account_code === code)
        .reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0);
    return { service, posted, balance, skips, opts, failed: () => failure };
  };

  it('$300.000 descontados en dos nóminas dejan la cuenta del empleado en $0', async () => {
    const { service, balance } = build();
    await service.onEmployeeAdvanceDelivered({ ...event, payment_source: 'cash' });
    expect(balance(ADVANCES)).toBe(300_000);
    expect(balance(CASH)).toBe(-300_000);

    const payroll = {
      payroll_item_id: 1,
      employee_id: 7,
      employee_name: 'Ana Pérez',
      employee_document: '123',
      cost_center: 'administrative',
      total_earnings: 1_000_000,
      total_deductions: 150_000,
      net_pay: 850_000,
      earnings: { total: 1_000_000 },
      deductions: { advance_deduction: 150_000, total: 150_000 },
      employer_costs: {},
      provisions: {},
    };
    const lines = [
      ...(await (service as any).buildPayrollAccrualLinesForItem(1, 2, payroll)),
      ...(await (service as any).buildPayrollAccrualLinesForItem(1, 2, payroll)),
    ];
    expect(balance(ADVANCES, lines)).toBe(0);
    // El descuento es de ESTE empleado: así cuadra su auxiliar, no solo la cuenta.
    for (const line of lines.filter((l: any) => l?.account_code === ADVANCES)) {
      expect(line.third_party).toMatchObject({ id: 7, type: 'employee' });
    }
  });

  it('el dinero sale del banco elegido, o de la cuenta puente si es otro medio', async () => {
    const bank = build({ bank_code: '11100501' });
    await bank.service.onEmployeeAdvanceDelivered({
      ...event,
      payment_source: 'bank',
      bank_account_id: 5,
    });
    expect(bank.balance('11100501')).toBe(-300_000);

    const other = build();
    await other.service.onEmployeeAdvanceDelivered({ ...event, payment_source: 'other' });
    expect(other.balance(DEFAULT_ACCOUNT_MAPPINGS['expense.paid.other'].code)).toBe(-300_000);
  });

  it('pago manual y cancelación bajan la deuda a $0, cada uno una vez por origen', async () => {
    const { service, posted, balance } = build({ bank_code: '11100501' });
    await service.onEmployeeAdvanceDelivered({
      ...event,
      payment_source: 'bank',
      bank_account_id: 5,
    });
    await service.onEmployeeAdvancePayment({
      ...event,
      amount: 100_000,
      payment_id: 71,
      payment_date: '2026-12-20',
      payment_source: 'cash',
    });
    await service.onEmployeeAdvanceCancelled({ ...event, amount: 200_000 });

    expect(balance(ADVANCES)).toBe(0);
    expect(balance(CASH)).toBe(100_000);
    expect(balance('11100501')).toBe(-100_000);
    expect(posted.map((e) => [e.source_type, e.source_id])).toEqual([
      ['employee_advance.delivered', 3],
      ['employee_advance.payment', 71],
      ['employee_advance.cancelled', 3],
    ]);
    expect(posted[1].entry_date).toEqual(new Date('2026-12-20T00:00:00.000Z'));
  });

  it('un anticipo anterior, sin entrega registrada, no se toca', async () => {
    const { service, posted } = build();
    await service.onEmployeeAdvancePayment({ ...event, payment_id: 71 });
    await service.onEmployeeAdvanceCancelled(event);
    expect(posted).toHaveLength(0);
  });

  it('una entrega que falla antes de su asiento queda en la bandeja y se repite entera', async () => {
    const { service, balance, failed } = build({ bank_code: '11100501' });
    const listener = Object.create(
      AccountingEventsListener.prototype,
    ) as AccountingEventsListener;
    Object.assign(listener, {
      auto_entry_service: service,
      logger: { log: jest.fn(), error: jest.fn() },
      isFlowEnabled: jest.fn(async () => true),
    });
    jest
      .spyOn(service as any, 'resolveBankAccountChartCode')
      .mockRejectedValueOnce(new Error('timeout'));
    await listener.handleEmployeeAdvanceDelivered({
      ...event,
      payment_source: 'bank',
      bank_account_id: 5,
    });
    expect(failed().event_payload).toMatchObject({
      source_type: 'employee_advance.delivered',
      source_id: 3,
      lines: [],
      employee_advance: { step: 'delivered' },
    });

    // La cancelación usa el banco de la entrega aunque ella siga pendiente.
    await service.onEmployeeAdvanceCancelled(event);
    expect(balance('11100501')).toBe(300_000);

    const saved = failed().event_payload.employee_advance;
    await expect(service.retryEmployeeAdvance(saved.step, saved.event)).resolves.toBe(true);
    expect(balance(ADVANCES)).toBe(0);
    expect(balance('11100501')).toBe(0);
  });

  it('un pago con fecha de un mes cerrado solo se frena si la entrega está en la contabilidad', async () => {
    const payment = {
      advance_id: 3,
      organization_id: 1,
      store_id: 2,
      payment_date: '2026-10-20',
    };
    const { service } = build({ closed: true });
    await expect(service.isEmployeeAdvancePaymentDateClosed(payment)).resolves.toBe(false);
    await service.onEmployeeAdvanceDelivered({ ...event, payment_source: 'cash' });
    await expect(service.isEmployeeAdvancePaymentDateClosed(payment)).resolves.toBe(true);

    const open = build();
    await open.service.onEmployeeAdvanceDelivered({ ...event, payment_source: 'cash' });
    await expect(open.service.isEmployeeAdvancePaymentDateClosed(payment)).resolves.toBe(false);
  });

  it('entrega omitida por la contabilidad apagada: el pago y la cancelación la esperan', async () => {
    const { service, posted, balance, skips, opts, failed } = build({ accounting_off: true });
    await service.onEmployeeAdvanceDelivered({ ...event, payment_source: 'cash' });
    opts.accounting_off = false;

    await service.onEmployeeAdvancePayment({
      ...event,
      amount: 100_000,
      payment_id: 71,
      payment_source: 'cash',
    });
    await service.onEmployeeAdvanceCancelled({ ...event, amount: 200_000 });
    expect(posted).toHaveLength(0);
    expect(skips.map((s) => [s.cause, s.source_type, s.source_id])).toEqual([
      ['SKIPPED_ORIGIN_UNPOSTED', 'employee_advance.payment', 71],
      ['SKIPPED_ORIGIN_UNPOSTED', 'employee_advance.cancelled', 3],
    ]);

    // Reintentarlos antes que la entrega no asienta nada y siguen abiertos.
    const retries = skips.map((s) => s.event_payload.employee_advance);
    for (const { step, event: saved } of retries) {
      await expect(service.retryEmployeeAdvance(step, saved)).resolves.toBe(false);
    }
    expect(posted).toHaveLength(0);

    // Con la entrega ya asentada, todo cuadra en cero.
    await service.createAutoEntry(failed().event_payload);
    for (const { step, event: saved } of retries) {
      await expect(service.retryEmployeeAdvance(step, saved)).resolves.toBe(true);
    }
    expect(balance(ADVANCES)).toBe(0);
    expect(balance(CASH)).toBe(0);
  });

  it('si la entrega espera en la bandeja, cancelar la reversa igual', async () => {
    const { service, posted, balance, failed } = build({ fail_delivery: true });
    await expect(
      service.onEmployeeAdvanceDelivered({ ...event, payment_source: 'cash' }),
    ).rejects.toThrow('sin periodo');
    await service.onEmployeeAdvanceCancelled(event);
    expect(posted).toHaveLength(1);
    // Al reintentar la entrega, los dos asientos suman cero.
    const retried = failed().event_payload.lines;
    expect(balance(ADVANCES, retried)).toBe(0);
    expect(balance(CASH, retried)).toBe(0);
  });
});
