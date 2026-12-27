import { EventEmitter2 } from '@nestjs/event-emitter';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants';
import { AccountsReceivableService } from './accounts-receivable.service';
import { AccountingEventsListener } from '../accounting/auto-entries/accounting-events.listener';
import { AutoEntryService } from '../accounting/auto-entries/auto-entry.service';

/**
 * u3-21 (Q23 = B) — Como dueño o contador de una tienda en Contabilidad →
 * Cartera, registro un abono a una CxC y quiero que quede asentado en
 * contabilidad, sin que el dinero que entró por el POS se asiente dos veces.
 *
 * Pasos: 1) Cartera → la CxC → «Registrar pago» 300.000 en efectivo.
 * 2) Contabilidad → Asientos: «Pago de cartera (CxC)». Un abono que viene del
 * POS (con `payment_id`) no genera un asiento nuevo.
 *
 * Cadena real: `registerPayment` → `ar.payment_registered` (EventEmitter2) →
 * `AccountingEventsListener` → `AutoEntryService.onArPaymentRegistered`, con
 * el motor (`createAutoEntry`) espiado.
 */

const ORG = 7;
const STORE = 3;
const PAYMENT_DATE = new Date('2026-12-13T15:00:00Z');

type Row = Record<string, any>;

function arRow(overrides: Row = {}): Row {
  return {
    id: 50,
    store_id: STORE,
    organization_id: ORG,
    customer_id: 21,
    source_type: 'credit_sale',
    source_id: 42,
    document_number: 'ORD-42',
    original_amount: 1000000,
    paid_amount: 0,
    cancelled_amount: 0,
    balance: 1000000,
    status: 'open',
    customer: {
      first_name: 'Ana',
      last_name: 'Pérez',
      legal_name: null,
      document_number: '1020304050',
    },
    ...overrides,
  };
}

function setup(opts: {
  ar?: Row;
  flowEnabled?: boolean;
  creditSalePosted?: boolean;
} = {}) {
  const ar = arRow(opts.ar);
  const log: string[] = [];

  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 42, state: 'completed' }]),
    $executeRawUnsafe: jest.fn().mockResolvedValue(0),
    accounts_receivable: {
      findFirst: jest.fn().mockResolvedValue(ar),
      update: jest.fn(async ({ data }: Row) => ({ ...ar, ...data })),
    },
    ar_payments: {
      create: jest.fn(async ({ data }: Row) => ({ id: 900, ...data, payment_date: PAYMENT_DATE })),
    },
    order_items: { findMany: jest.fn().mockResolvedValue([]) },
    payments: {
      findFirst: jest.fn().mockResolvedValue({ state: 'succeeded' }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    order_installments: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
    },
    orders: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
    agreement_installments: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const ar_prisma = {
    accounts_receivable: { findFirst: jest.fn().mockResolvedValue(ar) },
    orders: { findFirst: jest.fn().mockResolvedValue({ order_number: 'ORD-42', customer_id: 21 }) },
    $transaction: jest.fn(async (cb: (t: unknown) => Promise<unknown>) => {
      log.push('tx:start');
      const out = await cb(tx);
      log.push('tx:commit');
      return out;
    }),
  };

  // Motor contable con lecturas de origen y cuentas por llave.
  const CODES: Record<string, string> = {
    'payment.received.cash': '110505',
    'payment.received.bank': '111005',
    'payment.received.accounts_receivable': '130505',
  };
  const unscoped = {
    invoices: { findFirst: jest.fn().mockResolvedValue(null) },
    accounting_entries: {
      findFirst: jest.fn().mockResolvedValue(opts.creditSalePosted ? { id: 5 } : null),
    },
    stores: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Bogota' }) },
  };
  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const fiscal_gate = {
    isAreaEnabled: jest.fn().mockResolvedValue(true),
    isSubflowEnabled: jest.fn().mockResolvedValue(opts.flowEnabled ?? true),
  };
  const auto_entry = new AutoEntryService(
    { withoutScope: () => unscoped } as any,
    {
      resolveForPosting: jest.fn(async (_o: number, key: string) =>
        CODES[key] ? { account_code: CODES[key], origin: 'default' } : null,
      ),
    } as any,
    { resolveAccountingEntityForFiscal: jest.fn() } as any,
    fiscal_gate as any,
    failures as any,
  );
  const create = jest
    .spyOn(auto_entry, 'createAutoEntry')
    .mockResolvedValue({ id: 1 } as any);

  const listener = new AccountingEventsListener(
    auto_entry,
    {} as any,
    fiscal_gate as any,
    {} as any,
    failures as any,
  );
  const emitter = new EventEmitter2();
  const pending: Promise<unknown>[] = [];
  // El nombre del evento sale del metadato REAL de `@OnEvent` del listener:
  // si el decorador no coincide con lo que emite el servicio, no hay asiento.
  const [{ event: listenedEvent }] = Reflect.getMetadata(
    EVENT_LISTENER_METADATA,
    AccountingEventsListener.prototype.handleArPaymentRegistered,
  ) as Array<{ event: string }>;
  emitter.on(listenedEvent, (event: Row) => {
    log.push('emit:ar.payment_registered');
    pending.push(listener.handleArPaymentRegistered(event as any));
  });
  const emitSpy = jest.spyOn(emitter, 'emit');

  const service = new AccountsReceivableService(
    ar_prisma as any,
    emitter,
    { recordModuleCashMovement: jest.fn().mockResolvedValue({ id: 1 }) } as any,
    { assertSessionForSales: jest.fn().mockResolvedValue(undefined) } as any,
  );
  const settle = () => Promise.all(pending);
  const arPaymentEmits = () =>
    emitSpy.mock.calls.filter(([name]) => name === 'ar.payment_registered');
  return { service, create, failures, fiscal_gate, log, settle, arPaymentEmits, tx };
}

describe('AccountsReceivableService.registerPayment → asiento del abono de Cartera (u3-21)', () => {
  it('abono manual (sin payment_id): emite ar.payment_registered después del commit con el payload del contrato', async () => {
    const { service, log, arPaymentEmits, settle } = setup({ creditSalePosted: true });

    await service.registerPayment(50, { amount: 300000, payment_method: 'cash' }, 9);
    await settle();

    expect(log).toEqual(['tx:start', 'tx:commit', 'emit:ar.payment_registered']);
    expect(arPaymentEmits()).toHaveLength(1);
    expect(arPaymentEmits()[0][1]).toEqual({
      ar_id: 50,
      ar_payment_id: 900,
      organization_id: ORG,
      store_id: STORE,
      customer_id: 21,
      customer: { id: 21, name: 'Ana Pérez', tax_id: '1020304050' },
      amount: 300000,
      payment_method: 'cash',
      payment_date: PAYMENT_DATE,
      source_type: 'credit_sale',
      source_id: 42,
      document_number: 'ORD-42',
      user_id: 9,
    });
  });

  it('venta a crédito con credit_sale.created: un asiento ar_payment DR caja / CR cartera con el cliente', async () => {
    const { service, create, settle } = setup({ creditSalePosted: true });

    const result = await service.registerPayment(50, { amount: 300000, payment_method: 'cash' }, 9);
    await settle();

    // La CxC queda «Parcial» con saldo 700.000, como hoy.
    expect(result.ar).toEqual(expect.objectContaining({ status: 'partial', balance: 700000 }));
    expect(create).toHaveBeenCalledTimes(1);
    const arg = create.mock.calls[0][0] as Row;
    expect(arg.source_type).toBe('ar_payment');
    expect(arg.source_id).toBe(900);
    expect(arg.lines.filter(Boolean)).toEqual([
      expect.objectContaining({ account_code: '110505', debit_amount: 300000 }),
      expect.objectContaining({
        account_code: '130505',
        credit_amount: 300000,
        third_party: { id: 21, type: 'customer', name: 'Ana Pérez', tax_id: '1020304050' },
      }),
    ]);
  });

  it('abono con payment_id (carril POS): no emite el evento ni crea un asiento adicional', async () => {
    const { service, create, arPaymentEmits, settle } = setup({ creditSalePosted: true });

    await service.registerPayment(
      50,
      { amount: 300000, payment_method: 'cash', payment_id: 777 },
      9,
    );
    await settle();

    expect(arPaymentEmits()).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('abono con already_received (sobrante aplicado, QUI-1360): no emite el evento; su asiento es credit_surplus.applied (PERLA-C2)', async () => {
    const { service, create, arPaymentEmits, settle } = setup({ creditSalePosted: true });

    await service.registerPayment(
      50,
      { amount: 300000, payment_method: 'cash', already_received: true },
      9,
    );
    await settle();

    expect(arPaymentEmits()).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('venta a crédito sin credit_sale.created: el abono se guarda, sin asiento y con fila SKIPPED_ORIGIN_UNPOSTED', async () => {
    const { service, create, failures, settle, tx } = setup({ creditSalePosted: false });

    await expect(
      service.registerPayment(50, { amount: 300000, payment_method: 'cash' }, 9),
    ).resolves.toEqual(expect.objectContaining({ payment: expect.objectContaining({ id: 900 }) }));
    await settle();

    expect(tx.ar_payments.create).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: 'ar_payment',
        source_id: 900,
        cause: 'SKIPPED_ORIGIN_UNPOSTED',
        organization_id: ORG,
        store_id: STORE,
      }),
    );
  });

  it('CxC de apertura importada: el abono se asienta', async () => {
    const { service, create, settle } = setup({
      ar: { source_type: 'import_opening_receivable', source_id: 1234, document_number: 'FV-9' },
    });

    await service.registerPayment(50, { amount: 300000, payment_method: 'bank_transfer' }, 9);
    await settle();

    expect(create).toHaveBeenCalledTimes(1);
    const arg = create.mock.calls[0][0] as Row;
    expect(arg.description).toBe('Pago de cartera (CxC) - Doc FV-9 #50');
    expect(arg.lines.filter(Boolean)[0]).toEqual(
      expect.objectContaining({ account_code: '111005', debit_amount: 300000 }),
    );
  });

  it('pagar el saldo restante: segundo asiento y la CxC queda «Pagada»', async () => {
    const { service, create, settle } = setup({
      creditSalePosted: true,
      ar: { paid_amount: 300000, balance: 700000, status: 'partial' },
    });

    const result = await service.registerPayment(50, { amount: 700000, payment_method: 'cash' }, 9);
    await settle();

    expect(result.ar).toEqual(expect.objectContaining({ status: 'paid', balance: 0 }));
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0][0] as Row).lines.filter(Boolean)[1]).toEqual(
      expect.objectContaining({ credit_amount: 700000 }),
    );
  });

  it('flujo contable de cartera (ar_ap) apagado: sin asiento, sin fila y sin error', async () => {
    const { service, create, failures, fiscal_gate, settle } = setup({
      flowEnabled: false,
      creditSalePosted: true,
    });

    await expect(
      service.registerPayment(50, { amount: 300000, payment_method: 'cash' }, 9),
    ).resolves.toBeDefined();
    await settle();

    expect(fiscal_gate.isSubflowEnabled).toHaveBeenCalledWith(ORG, STORE, 'ar_ap');
    expect(create).not.toHaveBeenCalled();
    expect(failures.recordSkip).not.toHaveBeenCalled();
    expect(failures.recordFailure).not.toHaveBeenCalled();
  });

  it('un fallo del motor (p. ej. periodo cerrado) nunca llega a quien registra el abono', async () => {
    const { service, create, settle } = setup({ creditSalePosted: true });
    create.mockRejectedValueOnce(new Error('FISCAL_PERIOD_CLOSED'));

    await expect(
      service.registerPayment(50, { amount: 300000, payment_method: 'cash' }, 9),
    ).resolves.toBeDefined();
    await expect(settle()).resolves.toBeDefined();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
