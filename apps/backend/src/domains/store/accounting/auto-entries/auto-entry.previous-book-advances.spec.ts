import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1451 — lo que un cliente dejó pagado antes de pasar a una sola empresa está
 * en el libro de su tienda: ahí se completa, se devuelve o se retiene. Si salda
 * una venta de otro libro, primero se traslada.
 */
const STORE_BOOK = 70;
const ORGANIZATION_BOOK = 90;

function build(overrides: Record<string, unknown> = {}) {
  const rows = { findMany: async () => [{ id: 1 }], findUnique: async () => ({ reservation_id: 4 }) };
  const db = {
    accounting_entries: { findFirst: jest.fn(async () => ({ accounting_entity_id: STORE_BOOK })) },
    layaway_payments: rows,
    service_deposits: { ...rows, findFirst: async () => null },
    lodging_deposits: rows,
    lodging_reservation_payments: rows,
    payments: {
      ...rows,
      findUnique: async () => ({ order_id: 500 }),
      groupBy: async () => [{ customer_id: 9, _sum: { amount: 100_000 } }],
    },
    bank_accounts: { findFirst: async () => null },
    stores: { findUnique: async () => ({ timezone: 'America/Bogota' }) },
    ...overrides,
  };
  const service = new AutoEntryService(
    { withoutScope: () => db } as any,
    {
      resolveForPosting: async (_org: number, key: string) => ({
        account_code: key,
        source: 'default',
        origin: 'system',
      }),
    } as any,
    {
      getFiscalScope: async () => 'ORGANIZATION',
      resolveAccountingEntityForFiscal: async () => ({ id: ORGANIZATION_BOOK }),
    } as any,
    { isAreaEnabled: async () => true, isSubflowEnabled: async () => true } as any,
    { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
  );
  const create = jest
    .spyOn(service, 'createAutoEntry')
    .mockImplementation(async (event) => ({ id: 1, accounting_entity_id: event.accounting_entity_id }) as any);
  const books = () =>
    create.mock.calls.map(([event]) => [event.source_type, event.accounting_entity_id]);
  return { service, create, books };
}

const base = { organization_id: 1, store_id: 3, amount: 100_000 };
const customer = { id: 9, type: 'customer' as const };

describe('AutoEntryService · anticipos de antes del cambio de modo (QUI-1451)', () => {
  it.each<[string, (service: AutoEntryService) => Promise<unknown>]>([
    [
      'layaway.payment',
      (s) => s.onLayawayPaymentReceived({ ...base, payment_id: 2, plan_number: 'P1' }),
    ],
    [
      'layaway.cancelled',
      (s) =>
        s.onLayawayCancelled({
          ...base,
          plan_id: 2,
          plan_number: 'P1',
          total_paid: 100_000,
          refund_amount: 100_000,
          cancellation_fee: 0,
        }),
    ],
    [
      'service_deposit.received',
      (s) =>
        s.onServiceDepositReceived({
          ...base,
          deposit_id: 2,
          booking_id: 7,
          session_id: null,
          payment_method_type: 'cash',
          customer,
        }),
    ],
    [
      'service_deposit.refunded',
      (s) =>
        s.onServiceDepositRefunded({
          ...base,
          deposit_id: 3,
          booking_id: 7,
          session_id: null,
          payment_method_type: 'cash',
          customer,
        }),
    ],
    [
      'lodging.deposit',
      (s) => s.onLodgingDeposit({ ...base, deposit_id: 2, reservation_number: 'H1', payment_method_type: 'cash' }),
    ],
    [
      'lodging.deposit_retained',
      (s) => s.onLodgingDepositRetained({ ...base, deposit_id: 2, reservation_number: 'H1' }),
    ],
    [
      'lodging.reservation_payment',
      (s) => s.onLodgingReservationPayment({ ...base, reservation_payment_id: 2, reservation_number: 'H1' }),
    ],
    [
      'lodging.reservation_payment_retained',
      (s) =>
        s.onLodgingReservationPaymentRetained({ ...base, reservation_payment_id: 2, reservation_number: 'H1' }),
    ],
    [
      'lodging.folio_payment',
      (s) => s.onLodgingFolioPayment({ ...base, payment_id: 2, order_number: 'F1', payment_method_type: 'cash' }),
    ],
  ])('%s va al libro del primer anticipo', async (source_type, post) => {
    const { service, books } = build();
    await post(service);
    expect(books()).toEqual([[source_type, STORE_BOOK]]);
  });

  it('el sobrante de un crédito que abona una venta nueva se traslada y salda la cartera de esa venta', async () => {
    const { service, create, books } = build({
      ar_payments: { findFirst: async () => ({ accounts_receivable_id: 8 }) },
    });
    jest.spyOn(service as any, 'receivableEntityId').mockResolvedValue(undefined);
    await service.onCreditSurplusResolved({
      ...base,
      payment_id: 2,
      order_id: 500,
      applied_to: { ar_payment_id: 31, order_number: 'V-9' },
      customer,
    });
    expect(books()).toEqual([
      ['credit_surplus.carried_out', STORE_BOOK],
      ['credit_surplus.carried_in', ORGANIZATION_BOOK],
      [expect.any(String), ORGANIZATION_BOOK],
    ]);
    const amounts = create.mock.calls.slice(0, 2).map(([event]) =>
      event.lines.map((line) => [line!.account_code, line!.debit_amount, line!.credit_amount]),
    );
    expect(amounts).toEqual([
      [
        ['wallet.debit.customer_advance', 100_000, 0],
        ['intercompany_transfer.received.payable', 0, 100_000],
      ],
      [
        ['intercompany_transfer.shipped.receivable', 100_000, 0],
        ['wallet.debit.customer_advance', 0, 100_000],
      ],
    ]);
  });

  it('si el traslado falla, el abono se registra igual', async () => {
    const { service, create, books } = build({
      ar_payments: { findFirst: async () => ({ accounts_receivable_id: 8 }) },
    });
    jest.spyOn(service as any, 'receivableEntityId').mockResolvedValue(undefined);
    create.mockRejectedValueOnce(new Error('mes cerrado'));
    await service.onCreditSurplusResolved({
      ...base,
      payment_id: 2,
      order_id: 500,
      applied_to: { ar_payment_id: 31, order_number: 'V-9' },
      customer,
    });
    expect(books()).toHaveLength(3);
    expect(books()[2]).toEqual(['credit_surplus.applied', ORGANIZATION_BOOK]);
  });

  it('la venta del huésped queda donde entraron sus abonos, sin traslado', async () => {
    const { service, books } = build();
    const sale = jest.spyOn(service, 'onCreditSaleCreated').mockResolvedValue({ id: 2 } as any);
    await service.onLodgingFolioSale({
      ...base,
      order_id: 500,
      order_number: 'F1',
      subtotal_amount: 100_000,
      tax_amount: 0,
      total_amount: 100_000,
      customer: { id: 9 },
    });
    expect(sale.mock.calls[0][0].accounting_entity_id).toBe(STORE_BOOK);
    expect(books()).toEqual([['lodging.folio_sale_settlement', STORE_BOOK]]);
  });

  it('si la factura del huésped quedó en la organización, el anticipo se traslada antes de cruzarlo', async () => {
    const { service, books } = build();
    await (service as any).crossLodgingAdvance({
      ...base,
      source_type: 'lodging.folio_settlement',
      source_id: 120,
      order_id: 500,
      accounting_entity_id: ORGANIZATION_BOOK,
      total: 100_000,
      reference: 'FE-1',
    });
    expect(books()).toEqual([
      ['lodging.carried_out', STORE_BOOK],
      ['lodging.carried_in', ORGANIZATION_BOOK],
      ['lodging.folio_settlement', ORGANIZATION_BOOK],
    ]);
  });
});

/** QUI-1440 — un producto cancelado con abonos se corrige en el libro de cada abono. */
describe('AutoEntryService · corrección de una venta con abonos en dos libros', () => {
  const PREFIX = (AutoEntryService as any).POS_SALE_ENTRY_DESCRIPTION_PREFIX as string;
  const sold = (source_id: number, accounting_entity_id: number | null) => ({
    entry_id: accounting_entity_id ? source_id : null,
    source_type: 'payment.received',
    source_id,
    accounting_entity_id,
    description: `${PREFIX} 1`,
    lines: [],
  });
  const event = {
    event_id: 40,
    order_id: 500,
    order_number: 'V-1',
    organization_id: 1,
    store_id: 3,
    payments: [
      { payment_id: 11, change: { subtotal: -300_000 } },
      { payment_id: 12, change: { subtotal: -200_000 } },
    ],
  };
  const correct = (entries: ReturnType<typeof sold>[]) => {
    const built = build();
    jest.spyOn(built.service as any, 'documentEntries').mockResolvedValue(entries);
    const posted = () =>
      built.create.mock.calls.map(([entry]) => [
        entry.accounting_entity_id,
        entry.source_id,
        entry.one_per_book ?? false,
        entry.lines.reduce((sum, line) => sum + Number(line?.debit_amount ?? 0), 0),
      ]);
    return { ...built, posted };
  };

  it('con un solo libro, un solo asiento por el total', async () => {
    const { service, posted } = correct([sold(11, STORE_BOOK), sold(12, STORE_BOOK)]);
    await service.onBookedSaleCorrected(event);
    expect(posted()).toEqual([[STORE_BOOK, 40, false, 5_000]]);
  });

  it('con dos libros, un asiento en cada uno por lo de sus abonos', async () => {
    const { service, posted } = correct([sold(11, STORE_BOOK), sold(12, ORGANIZATION_BOOK)]);
    await service.onBookedSaleCorrected(event);
    expect(posted()).toEqual([
      [STORE_BOOK, 40, true, 3_000],
      [ORGANIZATION_BOOK, 40, true, 2_000],
    ]);
  });

  it('un abono que espera en la bandeja va al libro vigente', async () => {
    const { service, posted } = correct([sold(11, STORE_BOOK), sold(12, null)]);
    await service.onBookedSaleCorrected(event);
    expect(posted().map(([book]) => book)).toEqual([STORE_BOOK, ORGANIZATION_BOOK]);
  });

  it('si un libro falla, el otro recibe su asiento y el fallo se avisa', async () => {
    const { service, create, posted } = correct([sold(11, STORE_BOOK), sold(12, ORGANIZATION_BOOK)]);
    create.mockRejectedValueOnce(new Error('mes cerrado'));
    await expect(service.onBookedSaleCorrected(event)).rejects.toThrow('mes cerrado');
    expect(posted()).toHaveLength(2);
  });

  it('al anular un pago solo se deshace lo corregido en su libro', async () => {
    const { service } = build({
      payments: {
        findFirst: async () => ({
          gateway_response: {
            sale_corrections: [
              { event_id: 40, change: { subtotal: -300_000 } },
              { event_id: 41, change: { subtotal: -100_000 } },
            ],
          },
        }),
      },
    });
    jest.spyOn(service as any, 'documentEntries').mockResolvedValue([
      { source_id: 40, accounting_entity_id: STORE_BOOK },
      { source_id: 41, accounting_entity_id: ORGANIZATION_BOOK },
    ]);
    const undone = await (service as any).bookedCorrectionsOf(11, 1, STORE_BOOK);
    expect(undone).toMatchObject({ subtotal: -300_000 });
  });
});
