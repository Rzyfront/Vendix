import { canonicalMappingKey } from '../../../../common/services/data/default-account-mappings.data';
import { matchesWhere } from '../../../../testing/prisma-where-matcher';
import { AutoEntryService } from './auto-entry.service';
import { AccountingEntryRetryProcessor } from './processors/accounting-entry-retry.processor';

/**
 * u3-21 (Q23 = B) — Como dueño o contador de una tienda en Contabilidad →
 * Cartera, quiero que cada abono que registro a una cuenta por cobrar quede
 * asentado (DR caja/banco / CR cartera con el cliente como tercero), para que
 * el saldo de clientes del mayor sea igual a lo que Cartera dice que me deben.
 *
 * Las cuentas salen SIEMPRE por llave a través del motor (`resolveForPosting`):
 * caja/banco por `resolveCashBankKey(payment_method)` y la cartera por la llave
 * canónica del grupo de CxC `payment.received.accounts_receivable`.
 */

const CODES: Record<string, string> = {
  'payment.received.cash': '110505',
  'payment.received.bank': '111005',
  'payment.received.accounts_receivable': '130505',
};

/**
 * Como `getMappingRow` en producción: una llave miembro de un grupo de saldo
 * (`MAPPING_BALANCE_GROUPS`) resuelve la cuenta de su canónica. Se usa la
 * función REAL, así que si una llave sale del grupo la paridad deja de valer.
 */
const codeFor = (codes: Record<string, string>, key: string) =>
  codes[key] ?? codes[canonicalMappingKey(key)];

const ORG = 7;
const STORE = 3;

const baseEvent = {
  ar_id: 50,
  ar_payment_id: 900,
  organization_id: ORG,
  store_id: STORE,
  customer_id: 21,
  customer: { id: 21, name: 'Ana Pérez', tax_id: '1020304050' },
  amount: 300000,
  payment_method: 'cash',
  payment_date: new Date('2026-12-14T03:30:00Z'), // 13-dic 22:30 en Bogotá
  source_type: 'credit_sale',
  source_id: 42,
  document_number: 'ORD-42',
  user_id: 9,
};

type Row = Record<string, any>;

/** Servicio con el motor espiado (`createAutoEntry`) para leer las líneas. */
function buildSpied(opts: {
  creditSalePosted?: boolean;
  /** Folio hotelero cerrado a crédito sin factura (`lodging.folio_sale`). */
  folioSalePosted?: boolean;
  realInvoice?: boolean;
  codes?: Record<string, string>;
  autoAccounting?: boolean;
  invoiceLookupError?: Error;
  /** Filas abiertas de la bandeja. */
  tray?: Row[];
} = {}) {
  const codes = opts.codes ?? CODES;
  const mapping = {
    resolveForPosting: jest.fn(async (_o: number, key: string) =>
      codeFor(codes, key) ? { account_code: codeFor(codes, key), origin: 'default' } : null,
    ),
  };
  const invoicesFindFirst = jest.fn(async () => {
    if (opts.invoiceLookupError) throw opts.invoiceLookupError;
    return opts.realInvoice ? { id: 77 } : null;
  });
  const entries: Row[] = [
    ...(opts.creditSalePosted ? [{ id: 5, source_type: 'credit_sale.created' }] : []),
    ...(opts.folioSalePosted ? [{ id: 6, source_type: 'lodging.folio_sale' }] : []),
  ].map((row) => ({
    ...row, organization_id: ORG, store_id: STORE, source_id: 42, status: 'posted',
  }));
  const entriesFindFirst = jest.fn(
    async ({ where }: Row) => entries.find((row) => matchesWhere(row, where)) ?? null,
  );
  const unscoped = {
    invoices: { findFirst: invoicesFindFirst },
    accounting_entries: { findFirst: entriesFindFirst },
    accounting_entry_failures: {
      findMany: jest.fn(async ({ where }: Row) =>
        (opts.tray ?? []).filter((row) => matchesWhere(row, where)),
      ),
    },
    stores: { findUnique: jest.fn(async () => ({ timezone: 'America/Bogota' })) },
  };
  const prisma = {
    withoutScope: () => unscoped,
    store_payment_methods: {
      findUnique: jest.fn(async () => ({ system_payment_method: { name: 'cash' } })),
    },
  };
  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const service = new AutoEntryService(
    prisma as any,
    mapping as any,
    { resolveAccountingEntityForFiscal: jest.fn() } as any,
    {
      isAreaEnabled: jest.fn().mockResolvedValue(true),
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
    } as any,
    failures as any,
    {
      isEnabled: jest.fn().mockResolvedValue(opts.autoAccounting ?? true),
      isEnabledForOrganization: jest.fn().mockResolvedValue(opts.autoAccounting ?? true),
    } as any,
  );
  const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
  return { service, create, failures, mapping, invoicesFindFirst, entriesFindFirst };
}

const argOf = (create: jest.SpyInstance, call = 0) => create.mock.calls[call][0] as Row;
const linesOf = (create: jest.SpyInstance, call = 0) =>
  (argOf(create, call).lines as Row[]).filter(Boolean);

/** Como quien cambia a un solo NIT, quiero que solo me frene un abono que todavía puede asentarse. */
describe('AutoEntryService.noticeCanPost — abono de Cartera', () => {
  const notice = (event: Row = {}) => ({
    organization_id: ORG,
    source_type: 'ar_payment',
    error_message: 'SKIPPED_ORIGIN_UNPOSTED: sin origen',
    event_payload: { [AutoEntryService.AR_PAYMENT_REPLAY_KEY]: { ...baseEvent, ...event } },
  });
  const sale = {
    organization_id: ORG, source_type: 'credit_sale.created', source_id: 42,
    resolved_at: null, error_message: 'Cuenta no encontrada',
  };

  it.each([
    ['la venta no está en los libros ni pendiente', {}, false],
    ['la venta ya entró', { creditSalePosted: true }, true],
    ['la venta tiene factura', { realInvoice: true }, true],
    ['la venta está pendiente', { tray: [sale] }, true],
    ['la venta quedó omitida', { tray: [{ ...sale, error_message: 'SKIPPED_FLOW_DISABLED: x' }] }, true],
    ['lo pendiente es de otra venta', { tray: [{ ...sale, source_id: 43 }] }, false],
    ['la fila de la venta ya se cerró', { tray: [{ ...sale, resolved_at: new Date() }] }, false],
  ])('%s', async (_name, opts, expected) => {
    const { service, create, failures } = buildSpied(opts);
    await expect(service.noticeCanPost(notice())).resolves.toBe(expected);
    expect(create).not.toHaveBeenCalled();
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });

  it('una cuenta que no nace de una venta no tiene asiento automático', async () => {
    const { service } = buildSpied();
    await expect(service.noticeCanPost(notice({ source_type: 'manual' }))).resolves.toBe(false);
  });

  it('si no se puede leer el origen, falla en vez de decir que no', async () => {
    const { service } = buildSpied({ invoiceLookupError: new Error('sin conexión') });
    await expect(service.noticeCanPost(notice())).rejects.toThrow('sin conexión');
  });

  it('un aviso que no se reconoce cuenta como que sí', async () => {
    const { service } = buildSpied();
    await expect(service.noticeCanPost({ ...notice(), event_payload: null })).resolves.toBe(true);
  });
});

describe('AutoEntryService.onArPaymentRegistered — asiento del abono de Cartera (u3-21)', () => {
  describe('cuentas por llave', () => {
    it('efectivo: DR caja (payment.received.cash) / CR cartera con el cliente como tercero', async () => {
      const { service, create, mapping } = buildSpied({ creditSalePosted: true });

      await service.onArPaymentRegistered(baseEvent);

      const arg = argOf(create);
      expect(arg).toEqual(
        expect.objectContaining({
          source_type: 'ar_payment',
          source_id: 900,
          organization_id: ORG,
          store_id: STORE,
          description: 'Pago de cartera (CxC) - Doc ORD-42 #50',
          user_id: 9,
        }),
      );
      expect(linesOf(create)).toEqual([
        expect.objectContaining({ account_code: '110505', debit_amount: 300000, credit_amount: 0 }),
        expect.objectContaining({
          account_code: '130505',
          debit_amount: 0,
          credit_amount: 300000,
          third_party: { id: 21, type: 'customer', name: 'Ana Pérez', tax_id: '1020304050' },
          mapping: { key: 'payment.received.accounts_receivable', origin: 'default' },
        }),
      ]);
      // Solo el motor resuelve cuentas, y por llave.
      expect(mapping.resolveForPosting.mock.calls.map((c) => c[1]).sort()).toEqual([
        'payment.received.accounts_receivable',
        'payment.received.cash',
      ]);
      expect(mapping.resolveForPosting).toHaveBeenCalledWith(ORG, 'payment.received.cash', STORE);
    });

    it('transferencia: DR la cuenta de banco del medio de pago (payment.received.bank)', async () => {
      const { service, create, failures } = buildSpied({ creditSalePosted: true });

      await service.onArPaymentRegistered({ ...baseEvent, payment_method: 'bank_transfer' });

      expect(linesOf(create)[0]).toEqual(
        expect.objectContaining({ account_code: '111005', debit_amount: 300000 }),
      );
      expect(failures.recordSkip).not.toHaveBeenCalled();
    });

    it.each([null, undefined, '  '])(
      'sin medio de pago (%p): DR caja con aviso en la bandeja, nunca en silencio',
      async (payment_method) => {
        const { service, create, failures } = buildSpied({ creditSalePosted: true });

        await service.onArPaymentRegistered({ ...baseEvent, payment_method });
        await new Promise((r) => setImmediate(r));

        expect(linesOf(create)[0]).toEqual(
          expect.objectContaining({ account_code: '110505', debit_amount: 300000 }),
        );
        expect(failures.recordSkip).toHaveBeenCalledTimes(1);
        expect(failures.recordSkip).toHaveBeenCalledWith(
          expect.objectContaining({
            cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
            organization_id: ORG,
            store_id: STORE,
            source_type: 'ar_payment.payment_method',
            source_id: 900,
            detail: expect.stringContaining('sin medio de pago'),
          }),
        );
      },
    );

    it('un aviso que falla no impide el asiento del abono sin medio', async () => {
      const { service, create, failures } = buildSpied({ creditSalePosted: true });
      failures.recordSkip.mockRejectedValue(new Error('bandeja caída'));

      await service.onArPaymentRegistered({ ...baseEvent, payment_method: null });

      expect(create).toHaveBeenCalledTimes(1);
    });

    // El cheque (opción de Cartera) no tiene llave propia en el motor: cae a
    // Bancos por el fallback de `resolveCashBankKey` y deja su aviso, igual
    // que en CxP; nunca en silencio.
    it.each(['check', 'trueque'])(
      'medio «%s» sin llave propia: Bancos con el aviso del motor en la bandeja',
      async (payment_method) => {
        const { service, create, failures } = buildSpied({ creditSalePosted: true });

        await service.onArPaymentRegistered({ ...baseEvent, payment_method });
        await new Promise((r) => setImmediate(r));

        expect(linesOf(create)[0]).toEqual(expect.objectContaining({ account_code: '111005' }));
        expect(failures.recordSkip).toHaveBeenCalledWith(
          expect.objectContaining({
            cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
            source_id: 900,
            organization_id: ORG,
          }),
        );
      },
    );

    it.each(['wallet', 'Saldo a favor'])(
      'medio «%s»: ni anticipos ni otra cuenta real; la partida va a la transitoria con su motivo',
      async (payment_method) => {
        const { service, create, failures, mapping } = buildSpied({ creditSalePosted: true });

        await service.onArPaymentRegistered({ ...baseEvent, payment_method });
        await new Promise((r) => setImmediate(r));

        const [debit, credit] = linesOf(create);
        expect(debit).toEqual(
          expect.objectContaining({
            account_code: '',
            debit_amount: 300000,
            unresolved: expect.objectContaining({
              key: 'wallet.debit.customer_advance',
              reason_text: expect.stringContaining('no descuenta la billetera'),
            }),
          }),
        );
        expect(credit).toEqual(
          expect.objectContaining({ account_code: '130505', credit_amount: 300000 }),
        );
        expect(mapping.resolveForPosting).not.toHaveBeenCalledWith(
          ORG,
          'wallet.debit.customer_advance',
          STORE,
        );
        expect(failures.recordSkip).not.toHaveBeenCalled();
      },
    );

    it('fecha del asiento = día del abono en la zona horaria de la tienda', async () => {
      const { service, create } = buildSpied({ creditSalePosted: true });

      await service.onArPaymentRegistered(baseEvent);

      expect(argOf(create).entry_date).toEqual(new Date(Date.UTC(2026, 11, 13)));
    });

    it('la llave de cuota es miembro del grupo de CxC: misma cuenta canónica (regla real)', () => {
      expect(canonicalMappingKey('installment_payment.received.accounts_receivable')).toBe(
        'payment.received.accounts_receivable',
      );
    });

    it('mismas cuentas que el abono POS de cuota de la misma venta (paridad para la anulación)', async () => {
      const { service, create } = buildSpied({ creditSalePosted: true });

      await service.onArPaymentRegistered(baseEvent);
      await service.onInstallmentPaymentReceived({
        credit_id: 42,
        installment_id: 1,
        payment_id: 901,
        amount: 300000,
        store_id: STORE,
        organization_id: ORG,
        store_payment_method_id: 1,
        credit_number: 'ORD-42',
        installment_number: 1,
        customer_id: 21,
        order_id: 42,
      });

      const shape = (call: number) =>
        linesOf(create, call).map((l) => [l.account_code, l.debit_amount, l.credit_amount]);
      expect(shape(0)).toEqual(shape(1));
      expect(shape(0)).toEqual([
        ['110505', 300000, 0],
        ['130505', 0, 300000],
      ]);
    });
  });

  describe('solo se asienta si el origen de la CxC tiene su débito en contabilidad', () => {
    it('venta a crédito con credit_sale.created posted: asienta', async () => {
      const { service, create, entriesFindFirst } = buildSpied({ creditSalePosted: true });

      await service.onArPaymentRegistered(baseEvent);

      expect(create).toHaveBeenCalledTimes(1);
      expect(entriesFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: ORG,
            source_type: 'credit_sale.created',
            source_id: 42,
            status: 'posted',
          }),
        }),
      );
    });

    it('venta con factura vigente: asienta; la factura se busca con org y tienda explícitas', async () => {
      const { service, create, invoicesFindFirst } = buildSpied({ realInvoice: true });

      await service.onArPaymentRegistered({ ...baseEvent, source_type: 'order' });

      expect(create).toHaveBeenCalledTimes(1);
      expect(invoicesFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            order_id: 42,
            organization_id: ORG,
            store_id: STORE,
          }),
        }),
      );
    });

    it('folio hotelero cerrado a crédito sin factura: asienta, su débito es lodging.folio_sale', async () => {
      const { service, create, failures, entriesFindFirst } = buildSpied({ folioSalePosted: true });

      await service.onArPaymentRegistered(baseEvent);

      expect(failures.recordSkip).not.toHaveBeenCalled();
      expect(linesOf(create).map((l) => [l.account_code, l.debit_amount, l.credit_amount])).toEqual([
        ['110505', 300000, 0],
        ['130505', 0, 300000],
      ]);
      expect(entriesFindFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: {
            organization_id: ORG,
            store_id: STORE,
            source_type: 'lodging.folio_sale',
            source_id: 42,
            status: 'posted',
          },
        }),
      );
    });

    it('la venta de folio de otra orden o de otra tienda no cuenta como débito de esta CxC', async () => {
      const { service, create, failures } = buildSpied({ folioSalePosted: true });

      await service.onArPaymentRegistered({ ...baseEvent, source_id: 43 });
      await service.onArPaymentRegistered({ ...baseEvent, store_id: STORE + 1 });

      expect(create).not.toHaveBeenCalled();
      expect(failures.recordSkip.mock.calls.map(([row]) => row.cause)).toEqual([
        'SKIPPED_ORIGIN_UNPOSTED',
        'SKIPPED_ORIGIN_UNPOSTED',
      ]);
    });

    it('venta a crédito sin credit_sale.created ni factura: sin asiento y fila SKIPPED_ORIGIN_UNPOSTED', async () => {
      const { service, create, failures } = buildSpied();

      const result = await service.onArPaymentRegistered(baseEvent);

      expect(result).toBeNull();
      expect(create).not.toHaveBeenCalled();
      expect(failures.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({
          organization_id: ORG,
          store_id: STORE,
          source_type: 'ar_payment',
          source_id: 900,
          cause: 'SKIPPED_ORIGIN_UNPOSTED',
          detail: expect.stringContaining('Reintentar'),
        }),
      );
      expect(failures.recordFailure).not.toHaveBeenCalled();
    });

    it('la fila guarda el EVENTO del abono (no un asiento armado) y no deja avisos de medio', async () => {
      const { service, failures, mapping } = buildSpied();

      await service.onArPaymentRegistered({ ...baseEvent, payment_method: 'trueque' });
      await new Promise((r) => setImmediate(r));

      // Sin asiento no se resuelven cuentas ni se avisa del medio: eso pasa
      // cuando «Reintentar» vuelve a ejecutar el handler con el origen ya contabilizado.
      expect(failures.recordSkip).toHaveBeenCalledTimes(1);
      expect(mapping.resolveForPosting).not.toHaveBeenCalled();
      const payload = failures.recordSkip.mock.calls[0][0].event_payload as Row;
      expect(Object.keys(payload)).toEqual([AutoEntryService.AR_PAYMENT_REPLAY_KEY]);
      expect(payload[AutoEntryService.AR_PAYMENT_REPLAY_KEY]).toEqual({
        ...baseEvent,
        payment_method: 'trueque',
      });
      expect(payload.lines).toBeUndefined();
      // Por JSON (como queda en la fila) sigue siendo un evento reproducible.
      expect(AutoEntryService.arPaymentReplayEvent(JSON.parse(JSON.stringify(payload)))).toEqual(
        expect.objectContaining({ ar_payment_id: 900, organization_id: ORG, store_id: STORE }),
      );
    });

    it('un asiento ya armado (falla de periodo cerrado) no se toma como evento reproducible', () => {
      expect(
        AutoEntryService.arPaymentReplayEvent({ source_type: 'ar_payment', source_id: 900, lines: [] }),
      ).toBeNull();
      expect(AutoEntryService.arPaymentReplayEvent(null)).toBeNull();
      expect(AutoEntryService.arPaymentReplayEvent({ ar_payment_event: { ar_payment_id: '900' } })).toBeNull();
    });

    it('evento sin snapshot del cliente: el tercero conserva al menos su id', async () => {
      const { service, create } = buildSpied({ creditSalePosted: true });
      const { customer: _omit, ...legacy } = baseEvent;

      await service.onArPaymentRegistered(legacy);

      expect(linesOf(create)[1].third_party).toEqual({ id: 21, type: 'customer' });
    });

    it('CxC de apertura importada: asienta siempre, sin buscar la venta', async () => {
      const { service, create, invoicesFindFirst, entriesFindFirst } = buildSpied();

      await service.onArPaymentRegistered({
        ...baseEvent,
        source_type: 'import_opening_receivable',
        source_id: 1234,
      });

      expect(create).toHaveBeenCalledTimes(1);
      expect(invoicesFindFirst).not.toHaveBeenCalled();
      expect(entriesFindFirst).not.toHaveBeenCalled();
    });

    // `dispatch_route`: desvío deliberado de §6.8 regla 2 (hoy ninguna CxC
    // nace de una ruta; ver el comentario de `resolveArPaymentOrigin`).
    it.each(['manual', 'dispatch_route'])(
      'origen «%s» sin débito comprobable: sin asiento y fila SKIPPED_ORIGIN_UNPOSTED',
      async (source_type) => {
        const { service, create, failures } = buildSpied({ creditSalePosted: true });

        await service.onArPaymentRegistered({ ...baseEvent, source_type, source_id: 3 });

        expect(create).not.toHaveBeenCalled();
        expect(failures.recordSkip).toHaveBeenCalledWith(
          expect.objectContaining({ cause: 'SKIPPED_ORIGIN_UNPOSTED', source_id: 900 }),
        );
      },
    );

    it('plan sin contabilidad automática: sin asiento y sin fila en el informe (QUI-1092)', async () => {
      const { service, create, failures, invoicesFindFirst, entriesFindFirst } = buildSpied({
        autoAccounting: false,
      });

      const result = await service.onArPaymentRegistered({ ...baseEvent, source_type: 'manual' });

      expect(result).toBeNull();
      expect(create).not.toHaveBeenCalled();
      expect(failures.recordSkip).not.toHaveBeenCalled();
      expect(failures.recordFailure).not.toHaveBeenCalled();
      expect(invoicesFindFirst).not.toHaveBeenCalled();
      expect(entriesFindFirst).not.toHaveBeenCalled();
    });

    it('lectura del origen caída: sin asiento, sin error al usuario y fila en el informe', async () => {
      const { service, create, failures } = buildSpied({
        invoiceLookupError: new Error('connection reset'),
      });

      await expect(service.onArPaymentRegistered(baseEvent)).resolves.toBeNull();

      expect(create).not.toHaveBeenCalled();
      expect(failures.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: 'SKIPPED_ORIGIN_UNPOSTED',
          source_type: 'ar_payment',
          source_id: 900,
          detail: expect.stringContaining('connection reset'),
        }),
      );
    });

    it('monto no positivo: sin asiento y fila SKIPPED_ZERO_AMOUNT', async () => {
      const { service, create, failures } = buildSpied({ creditSalePosted: true });

      await service.onArPaymentRegistered({ ...baseEvent, amount: 0 });

      expect(create).not.toHaveBeenCalled();
      expect(failures.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({ cause: 'SKIPPED_ZERO_AMOUNT', source_type: 'ar_payment' }),
      );
      // «Reintentar» repite el handler; nunca publica el evento como si fuera un asiento.
      expect(
        AutoEntryService.arPaymentReplayEvent(failures.recordSkip.mock.calls[0][0].event_payload),
      ).toEqual(expect.objectContaining({ ar_payment_id: 900, amount: 0 }));
    });
  });
});

const SUSPENSE = {
  id: 9,
  code: '289595',
  name: 'Partidas por clasificar',
  account_type: 'liability',
  nature: 'credit',
  accepts_entries: true,
  is_active: true,
};

/**
 * Motor REAL (`createAutoEntry` → `postAutoEntry`) sobre una base falsa que
 * aplica los filtros que construye el servicio.
 */
function buildEngine(opts: { closedPeriod?: boolean; codes?: Record<string, string> } = {}) {
  const tables: Record<string, Row[]> = {
    fiscal_periods: opts.closedPeriod
      ? [
          {
            id: 1,
            organization_id: ORG,
            accounting_entity_id: null,
            name: '2026-12',
            status: 'closed',
            start_date: new Date(Date.UTC(2026, 11, 1)),
            end_date: new Date(Date.UTC(2026, 11, 31, 23, 59, 59)),
          },
        ]
      : [],
    fiscal_close_sessions: [],
    accounting_entries: [],
    accounting_entry_lines: [],
    chart_of_accounts: [
      { id: 1, organization_id: ORG, accounting_entity_id: null, code: '110505' },
      { id: 2, organization_id: ORG, accounting_entity_id: null, code: '111005' },
      { id: 3, organization_id: ORG, accounting_entity_id: null, code: '130505' },
    ],
    invoices: [],
    stores: [{ id: STORE, timezone: 'America/Bogota' }],
  };
  let seq = 100;
  const model = (name: string) => ({
    findFirst: async ({ where }: Row = {}) =>
      tables[name].filter((r) => matchesWhere(r, where))[0] ?? null,
    findUnique: async ({ where }: Row = {}) =>
      tables[name].filter((r) => matchesWhere(r, where))[0] ?? null,
    findMany: async ({ where }: Row = {}) => tables[name].filter((r) => matchesWhere(r, where)),
    create: async ({ data }: Row) => {
      const row = { id: ++seq, ...data };
      tables[name].push(row);
      return { ...row };
    },
    createMany: async ({ data }: Row) => {
      for (const d of data as Row[]) tables[name].push({ id: ++seq, ...d });
      return { count: (data as Row[]).length };
    },
    updateMany: async () => ({ count: 0 }),
  });
  const client: Row = Object.fromEntries(Object.keys(tables).map((n) => [n, model(n)]));
  client.withoutScope = () => client;
  client.$executeRaw = async () => 0;
  client.$queryRaw = async () => [];
  client.$transaction = async (cb: (tx: unknown) => Promise<unknown>) => cb(client);

  const codes = opts.codes ?? CODES;
  const mapping = {
    resolveForPosting: jest.fn(async (_o: number, key: string) =>
      codeFor(codes, key) ? { account_code: codeFor(codes, key), origin: 'default' } : null,
    ),
    ensureSuspenseAccount: jest.fn(async () => SUSPENSE),
  };
  const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
  const isSubflowEnabled = jest.fn().mockResolvedValue(true);
  const service = new AutoEntryService(
    client as any,
    mapping as any,
    {
      resolveAccountingEntityForFiscal: jest.fn(async () => ({
        id: 35,
        organization_id: ORG,
        scope: 'STORE',
        store_id: STORE,
      })),
    } as any,
    { isAreaEnabled: jest.fn().mockResolvedValue(true), isSubflowEnabled } as any,
    failures as any,
  );
  const source_documents = (service as any).source_documents;
  jest.spyOn(source_documents, 'describeForWrite').mockResolvedValue({});
  jest.spyOn(source_documents, 'thirdPartyIdentities').mockResolvedValue(new Map());
  return { service, tables, failures, isSubflowEnabled };
}

const openingEvent = { ...baseEvent, source_type: 'import_opening_receivable', source_id: 1234 };

describe('AutoEntryService.onArPaymentRegistered — motor real (u3-21)', () => {
  it('crea un asiento «Pago» (auto_payment) con source ar_payment / ar_payments.id', async () => {
    const { service, tables, failures } = buildEngine();

    await service.onArPaymentRegistered(openingEvent);

    expect(failures.recordFailure).not.toHaveBeenCalled();
    expect(tables.accounting_entries).toHaveLength(1);
    expect(tables.accounting_entries[0]).toEqual(
      expect.objectContaining({
        organization_id: ORG,
        store_id: STORE,
        accounting_entity_id: 35,
        entry_type: 'auto_payment',
        source_type: 'ar_payment',
        source_id: 900,
        entry_date: new Date(Date.UTC(2026, 11, 13)),
      }),
    );
  });

  it('reintentar el evento no duplica el asiento (idempotente por ar_payments.id)', async () => {
    const { service, tables } = buildEngine();

    const first = await service.onArPaymentRegistered(openingEvent);
    const second = await service.onArPaymentRegistered(openingEvent);

    expect(tables.accounting_entries).toHaveLength(1);
    expect((second as Row).id).toBe((first as Row).id);
  });

  it('un segundo abono (otro ar_payments.id) es un segundo asiento', async () => {
    const { service, tables } = buildEngine();

    await service.onArPaymentRegistered(openingEvent);
    await service.onArPaymentRegistered({ ...openingEvent, ar_payment_id: 901, amount: 700000 });

    expect(tables.accounting_entries.map((e) => e.source_id)).toEqual([900, 901]);
  });

  it('periodo cerrado: rechaza, registra la falla y no crea asiento', async () => {
    const { service, tables, failures } = buildEngine({ closedPeriod: true });

    await expect(service.onArPaymentRegistered(openingEvent)).rejects.toThrow(/closed/);

    expect(tables.accounting_entries).toHaveLength(0);
    expect(failures.recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({ source_type: 'ar_payment', source_id: 900 }),
      expect.any(Error),
    );
  });

  it('cartera sin cuenta resuelta: el asiento va a la transitoria «Partidas por clasificar» con aviso', async () => {
    const { 'payment.received.accounts_receivable': _drop, ...codes } = CODES;
    const { service, tables, failures } = buildEngine({ codes });

    await service.onArPaymentRegistered(openingEvent);

    expect(tables.accounting_entries).toHaveLength(1);
    const credit = tables.accounting_entry_lines.find((l) => Number(l.credit_amount) > 0);
    expect(credit).toEqual(expect.objectContaining({ account_id: SUSPENSE.id }));
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_id: 900,
        cause: 'DETECTED_ACCOUNT_SUSPENSE',
        detail: expect.stringContaining('Partidas por clasificar'),
      }),
    );
    expect(failures.recordSkip).not.toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'SKIPPED_MISSING_MAPPING' }),
    );
  });

  it('saldo a favor (wallet): el débito va a la transitoria con aviso, no a anticipos ni a Bancos', async () => {
    const { service, tables, failures } = buildEngine();

    await service.onArPaymentRegistered({ ...openingEvent, payment_method: 'wallet' });

    expect(tables.accounting_entries).toHaveLength(1);
    const debit = tables.accounting_entry_lines.find((l) => Number(l.debit_amount) > 0);
    expect(debit).toEqual(expect.objectContaining({ account_id: SUSPENSE.id }));
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        source_id: 900,
        cause: 'DETECTED_ACCOUNT_SUSPENSE',
        detail: expect.stringContaining('no descuenta la billetera'),
      }),
    );
  });

  it('el asiento lleva al cliente como tercero con nombre y NIT (lo que pinta Asientos y agrupa el auxiliar)', async () => {
    const { service, tables } = buildEngine();

    await service.onArPaymentRegistered(openingEvent);

    const credit = tables.accounting_entry_lines.find((l) => Number(l.credit_amount) > 0);
    expect(credit).toEqual(
      expect.objectContaining({
        third_party_type: 'customer',
        third_party_id: 21,
        third_party_name: 'Ana Pérez',
        third_party_tax_id: '1020304050',
      }),
    );
  });

  /**
   * «Reintentar» en la bandeja pasa por el procesador de reintentos REAL: la
   * fila guarda el evento, el procesador re-ejecuta el handler y este vuelve a
   * comprobar el origen. Pulsar antes de contabilizar la venta no acredita una
   * cartera que contabilidad nunca debitó.
   */
  it('«Reintentar» la fila SKIPPED_ORIGIN_UNPOSTED vuelve a comprobar el origen: sin venta contabilizada no asienta; con ella, un solo asiento', async () => {
    const { service, tables, failures } = buildEngine();
    const arEntries = () => tables.accounting_entries.filter((e) => e.source_type === 'ar_payment');

    await expect(service.onArPaymentRegistered(baseEvent)).resolves.toBeNull();
    const skip = failures.recordSkip.mock.calls.find(
      ([s]) => s.cause === 'SKIPPED_ORIGIN_UNPOSTED',
    )![0];
    // La fila como la deja `recordSkip` (handler_key = source_type) y por JSON.
    const row = {
      id: 1,
      handler_key: skip.source_type,
      resolved_at: null as Date | null,
      event_payload: JSON.parse(
        JSON.stringify({ ...skip.event_payload, skip_cause: skip.cause }),
      ),
    };
    const failure_service = {
      findOne: jest.fn(async () => row),
      markResolved: jest.fn(async () => {
        row.resolved_at = new Date();
      }),
      recordAttempt: jest.fn(),
    };
    const processor = new AccountingEntryRetryProcessor(
      service,
      failure_service as any,
      {} as any,
      {} as any,
    );
    const job = { data: { failure_id: 1 } } as any;

    // 1) La venta sigue sin credit_sale.created: ni asiento ni fila resuelta.
    await processor.process(job);
    expect(arEntries()).toHaveLength(0);
    expect(failure_service.markResolved).not.toHaveBeenCalled();
    expect(failures.recordSkip).toHaveBeenLastCalledWith(
      expect.objectContaining({ cause: 'SKIPPED_ORIGIN_UNPOSTED', source_id: 900 }),
    );

    // 2) El contador contabiliza la venta y reintenta: un asiento, fila resuelta.
    tables.accounting_entries.push({
      id: 77,
      organization_id: ORG,
      source_type: 'credit_sale.created',
      source_id: 42,
      status: 'posted',
    });
    await processor.process(job);
    expect(failure_service.markResolved).toHaveBeenCalledWith(1);
    expect(arEntries()).toEqual([
      expect.objectContaining({
        entry_type: 'auto_payment',
        source_id: 900,
        entry_date: new Date(Date.UTC(2026, 11, 13)),
      }),
    ]);
    const accounts = tables.accounting_entry_lines.map((l) => [
      l.account_id,
      Number(l.debit_amount),
      Number(l.credit_amount),
    ]);
    expect(accounts).toEqual(
      expect.arrayContaining([
        [1, 300000, 0],
        [3, 0, 300000],
      ]),
    );

    // 3) Otro reintento del mismo evento no duplica.
    row.resolved_at = null;
    await processor.process(job);
    expect(arEntries()).toHaveLength(1);
  });

  it('«Reintentar» con un medio sin llave propia deja el aviso del motor junto con el asiento', async () => {
    const { service, failures } = buildEngine();
    const event = { ...openingEvent, payment_method: 'check' };

    await service.replayArPaymentRegistered(event);
    await new Promise((r) => setImmediate(r));

    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK', source_id: 900 }),
    );
  });

  it('«Reintentar» con el flujo de cartera (ar_ap) ya apagado no asienta', async () => {
    const { service, tables, isSubflowEnabled } = buildEngine();
    isSubflowEnabled.mockResolvedValue(false);

    await expect(service.replayArPaymentRegistered(openingEvent)).resolves.toBeNull();

    expect(isSubflowEnabled).toHaveBeenCalledWith(ORG, STORE, 'ar_ap');
    expect(tables.accounting_entries).toHaveLength(0);
  });
});
