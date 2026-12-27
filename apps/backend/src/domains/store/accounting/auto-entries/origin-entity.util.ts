import type { Prisma } from '@prisma/client';

/**
 * QUI-1451 · Libro (entidad contable) donde quedó registrado un documento.
 *
 * Al pasar al modo de la organización, lo anterior se queda en la entidad de su
 * tienda. Lo que después lo salda o lo deshace (cobro, retención, devolución,
 * pago, castigo) va a ese mismo libro: en el vigente dejaría una cuenta viva en
 * uno y negativa en el otro. Sin asiento de origen se devuelve `undefined`: la
 * entidad vigente, como siempre.
 */
type EntriesReader = Pick<Prisma.TransactionClient, 'accounting_entries'>;

type LodgingReader = EntriesReader &
  Pick<
    Prisma.TransactionClient,
    'lodging_deposits' | 'lodging_reservation_payments'
  >;

type CollectionReader = LodgingReader &
  Pick<Prisma.TransactionClient, 'payments' | 'lodging_folios'>;

export interface PostedOrigin {
  source_type: string | string[];
  ids: number[];
}

/** Entidad del asiento más antiguo de esos documentos. */
export async function postedOriginEntityId(
  db: EntriesReader,
  organization_id: number,
  origins: PostedOrigin[],
): Promise<number | undefined> {
  const sources = origins
    .filter((origin) => origin.ids.length > 0)
    .map(({ source_type, ids }) => ({
      source_type: Array.isArray(source_type) ? { in: source_type } : source_type,
      source_id: { in: ids },
    }));
  if (sources.length === 0) return undefined;
  const entry = await db.accounting_entries.findFirst({
    where: {
      organization_id,
      status: 'posted',
      accounting_entity_id: { not: null },
      OR: sources,
    },
    orderBy: { id: 'asc' },
    select: { accounting_entity_id: true },
  });
  return entry?.accounting_entity_id ?? undefined;
}

/**
 * Entidad donde ya se registró un cobro del pedido (o su venta a crédito). Con
 * la factura en borrador, ese cobro ya acreditó la cartera: la factura y los
 * demás cobros van al mismo libro.
 */
export async function orderCollectionEntityId(
  db: CollectionReader,
  params: {
    organization_id: number;
    order_id: number;
    /** Solo los cobros de esa parte de una cuenta dividida. */
    financial_account_id?: number | null;
  },
): Promise<number | undefined> {
  const payments = await db.payments.findMany({
    where: {
      order_id: params.order_id,
      ...(params.financial_account_id != null && {
        financial_account_id: params.financial_account_id,
      }),
    },
    select: { id: true },
  });
  const collected = await postedOriginEntityId(db, params.organization_id, [
    {
      source_type: [
        'payment.received',
        'lodging.folio_payment',
        'financial_account.payment_revenue',
        'financial_account.payment_receivable',
      ],
      ids: payments.map((payment) => payment.id),
    },
    { source_type: 'credit_sale.created', ids: [params.order_id] },
  ]);
  if (collected != null) return collected;
  // Cuenta de un huésped: su depósito o su pago en línea también son anticipo.
  const folio = await db.lodging_folios.findFirst({
    where: { order_id: params.order_id },
    select: { reservation_id: true },
  });
  return folio
    ? lodgingReservationEntityId(db, {
        organization_id: params.organization_id,
        reservation_id: folio.reservation_id,
      })
    : undefined;
}

/** Entidad donde ya se registró la factura o un cobro de una cuenta dividida. */
export async function financialAccountEntityId(
  db: CollectionReader & Pick<Prisma.TransactionClient, 'invoices'>,
  params: { organization_id: number; order_id: number; financial_account_id: number },
): Promise<number | undefined> {
  const { organization_id, financial_account_id } = params;
  const invoices = await db.invoices.findMany({
    where: { organization_id, financial_account_id, invoice_type: 'sales_invoice' },
    select: { id: true },
  });
  return (
    (await postedOriginEntityId(db, organization_id, [
      { source_type: 'invoice.validated', ids: invoices.map((row) => row.id) },
    ])) ?? orderCollectionEntityId(db, params)
  );
}

/**
 * Entidad donde se deshace la venta de un pedido: la de su nota crédito, si ya
 * hay una registrada (la salida del dinero cruza la cuenta que ella acreditó);
 * si no, la de la venta.
 */
export async function orderSaleEntityId(
  db: EntriesReader & Pick<Prisma.TransactionClient, 'payments' | 'invoices'>,
  params: { organization_id: number; order_id: number },
): Promise<number | undefined> {
  const { organization_id, order_id } = params;
  const [invoices, payments] = await Promise.all([
    db.invoices.findMany({
      where: {
        organization_id,
        OR: [{ order_id }, { related_invoice: { order_id } }],
      },
      select: { id: true, invoice_type: true },
    }),
    db.payments.findMany({ where: { order_id }, select: { id: true } }),
  ]);
  const idsOf = (note: boolean) =>
    invoices
      .filter((invoice) => (invoice.invoice_type === 'credit_note') === note)
      .map((invoice) => invoice.id);
  return (
    (await postedOriginEntityId(db, organization_id, [
      { source_type: 'credit_note.accepted', ids: idsOf(true) },
    ])) ??
    postedOriginEntityId(db, organization_id, [
      { source_type: 'invoice.validated', ids: idsOf(false) },
      {
        source_type: [
          'credit_sale.created',
          'lodging.folio_sale',
          'order.zero_total_sale',
        ],
        ids: [order_id],
      },
      {
        source_type: [
          'payment.received',
          'financial_account.payment_revenue',
          'financial_account.payment_receivable',
        ],
        ids: payments.map((payment) => payment.id),
      },
    ])
  );
}

type PayableReader = EntriesReader &
  Pick<
    Prisma.TransactionClient,
    | 'accounts_payable'
    | 'ap_payments'
    | 'purchase_order_payments'
    | 'purchase_order_receptions'
    | 'purchase_vat_contributions'
  >;

/** Asiento que creó la deuda, según el origen de la cuenta por pagar. */
const PAYABLE_ORIGIN_SOURCES: Record<string, string> = {
  expense: 'expense.approved',
  support_document: 'support_document.accepted',
  dispatch_route: 'dispatch_route.settlement',
};

/** Entidad donde quedó la deuda de una cuenta por pagar. */
export async function payableEntityId(
  db: PayableReader,
  params: { organization_id: number; ap_id: number },
): Promise<number | undefined> {
  const { organization_id, ap_id } = params;
  const payable = await db.accounts_payable.findFirst({
    where: { id: ap_id, organization_id },
    select: { source_type: true, source_id: true },
  });
  if (!payable?.source_id) return undefined;
  if (payable.source_type === 'purchase_order') {
    return purchaseOrderPayableEntityId(db, {
      organization_id,
      purchase_order_id: payable.source_id,
    });
  }
  const source_type = PAYABLE_ORIGIN_SOURCES[payable.source_type];
  return source_type
    ? postedOriginEntityId(db, organization_id, [
        { source_type, ids: [payable.source_id] },
      ])
    : undefined;
}

/**
 * Entidad donde está la deuda de una orden de compra: la de sus recepciones. Si
 * se recibió una parte antes del cambio y otra después, la más antigua que
 * todavía tenga saldo por pagar.
 */
export async function purchaseOrderPayableEntityId(
  db: PayableReader,
  params: { organization_id: number; purchase_order_id: number },
): Promise<number | undefined> {
  const { organization_id, purchase_order_id } = params;
  const receptions = await db.purchase_order_receptions.findMany({
    where: { purchase_order_id },
    select: { id: true },
  });
  const reception_ids = receptions.map((reception) => reception.id);
  if (reception_ids.length === 0) return undefined;
  const entriesOf = (origins: Prisma.accounting_entriesWhereInput[]) =>
    db.accounting_entries.findMany({
      where: {
        organization_id,
        status: 'posted',
        accounting_entity_id: { not: null },
        OR: origins,
      },
      orderBy: { id: 'asc' },
      select: { accounting_entity_id: true, total_debit: true },
    });
  const received = await entriesOf([
    { source_type: 'purchase_order.received', source_id: { in: reception_ids } },
  ]);
  const entities = [...new Set(received.map((entry) => entry.accounting_entity_id!))];
  if (entities.length <= 1) return entities[0];

  const [contributions, payments, ap_payments] = await Promise.all([
    db.purchase_vat_contributions.findMany({
      where: { organization_id, purchase_order_id },
      select: { id: true },
    }),
    db.purchase_order_payments.findMany({
      where: { purchase_order_id },
      select: { id: true },
    }),
    db.ap_payments.findMany({
      where: {
        accounts_payable: {
          organization_id,
          source_type: 'purchase_order',
          source_id: purchase_order_id,
        },
      },
      select: { id: true },
    }),
  ]);
  const idsOf = (rows: { id: number }[]) => ({ in: rows.map((row) => row.id) });
  const [taxes, settled] = await Promise.all([
    entriesOf([
      { source_type: 'purchase_vat_contribution', source_id: idsOf(contributions) },
    ]),
    entriesOf([
      { source_type: 'purchase_order.payment', source_id: idsOf(payments) },
      { source_type: 'ap_payment', source_id: idsOf(ap_payments) },
      {
        source_type: 'purchase_order.advance_reclass',
        source_id: { in: reception_ids },
      },
    ]),
  ]);
  // En todos estos asientos la línea de proveedores vale el total del asiento.
  const cents = (rows: typeof received, entity: number) =>
    rows
      .filter((row) => row.accounting_entity_id === entity)
      .reduce((sum, row) => sum + Math.round(Number(row.total_debit) * 100), 0);
  return (
    entities.find(
      (entity) =>
        cents(received, entity) + cents(taxes, entity) > cents(settled, entity),
    ) ?? entities[entities.length - 1]
  );
}

/**
 * Los anticipos de un cliente (2805) se quedan en el libro del primer abono:
 * los demás abonos, la entrega y la devolución van a ese mismo libro.
 */
export async function layawayEntityId(
  db: EntriesReader & Pick<Prisma.TransactionClient, 'layaway_payments'>,
  params: { organization_id: number; plan_id?: number; payment_id?: number },
): Promise<number | undefined> {
  const payments = await db.layaway_payments.findMany({
    where:
      params.plan_id != null
        ? { layaway_plan_id: params.plan_id }
        : { layaway_plan: { layaway_payments: { some: { id: params.payment_id } } } },
    select: { id: true },
  });
  return postedOriginEntityId(db, params.organization_id, [
    { source_type: 'layaway.payment', ids: payments.map((row) => row.id) },
  ]);
}

/** Libro del primer anticipo de una reserva o sesión de estación. */
export async function serviceDepositEntityId(
  db: EntriesReader & Pick<Prisma.TransactionClient, 'service_deposits'>,
  params: {
    organization_id: number;
    store_id?: number | null;
    booking_id?: number | null;
    session_id?: number | null;
  },
): Promise<number | undefined> {
  const { store_id, booking_id, session_id } = params;
  if (!store_id || (booking_id == null && session_id == null)) return undefined;
  const deposits = await db.service_deposits.findMany({
    where: {
      store_id,
      kind: 'received',
      ...(session_id != null ? { session_id } : { booking_id }),
    },
    select: { id: true },
  });
  return postedOriginEntityId(db, params.organization_id, [
    { source_type: 'service_deposit.received', ids: deposits.map((row) => row.id) },
  ]);
}

/** Libro del primer depósito o pago en línea de una reserva de hospedaje. */
export async function lodgingReservationEntityId(
  db: LodgingReader,
  params: { organization_id: number; reservation_id: number },
): Promise<number | undefined> {
  const where = { reservation_id: params.reservation_id };
  const select = { id: true };
  const [deposits, payments] = await Promise.all([
    db.lodging_deposits.findMany({ where: { ...where, kind: 'received' }, select }),
    db.lodging_reservation_payments.findMany({ where, select }),
  ]);
  return postedOriginEntityId(db, params.organization_id, [
    { source_type: 'lodging.deposit', ids: deposits.map((row) => row.id) },
    { source_type: 'lodging.reservation_payment', ids: payments.map((row) => row.id) },
  ]);
}

/**
 * Parte de un uso de la billetera que sale del saldo que el cliente ya tenía al
 * cambiar de modo (sigue en el libro de su tienda). Primero se gasta lo más
 * antiguo. `null`: nada que cruzar entre libros.
 */
export async function carriedWalletAmount(
  db: Pick<
    Prisma.TransactionClient,
    'accounting_entities' | 'fiscal_scope_audit_log' | 'wallet_transactions'
  >,
  params: {
    organization_id: number;
    store_id: number;
    usage: { payment_id: number } | { wallet_id: number; amount: number };
  },
): Promise<{
  entity_id: number;
  amount: number;
  wallet_transaction_id: number;
  spent_at: Date;
} | null> {
  const { organization_id, store_id, usage } = params;
  const change = await db.fiscal_scope_audit_log.findFirst({
    where: { organization_id },
    orderBy: { id: 'desc' },
    select: { new_value: true, changed_at: true },
  });
  if (change?.new_value !== 'ORGANIZATION') return null;
  const spent = await db.wallet_transactions.findFirst({
    where: {
      type: 'debit',
      state: 'completed',
      created_at: { gte: change.changed_at },
      wallet: { store_id, organization_id },
      ...('payment_id' in usage
        ? { reference_type: 'payment', reference_id: usage.payment_id }
        : { wallet_id: usage.wallet_id, amount: usage.amount }),
    },
    orderBy: { id: 'desc' },
    select: { id: true, wallet_id: true, amount: true, created_at: true },
  });
  if (!spent) return null;
  const [last_before, spent_before, entity] = await Promise.all([
    db.wallet_transactions.findFirst({
      where: {
        wallet_id: spent.wallet_id,
        state: 'completed',
        created_at: { lt: change.changed_at },
      },
      orderBy: { id: 'desc' },
      select: { balance_after: true },
    }),
    db.wallet_transactions.aggregate({
      where: {
        wallet_id: spent.wallet_id,
        type: 'debit',
        state: 'completed',
        created_at: { gte: change.changed_at },
        id: { lt: spent.id },
      },
      _sum: { amount: true },
    }),
    db.accounting_entities.findFirst({
      where: { organization_id, store_id, fiscal_scope: 'STORE', is_active: true },
      select: { id: true },
    }),
  ]);
  if (!entity) return null;
  const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
  const left = cents(last_before?.balance_after) - cents(spent_before._sum.amount);
  const amount = Math.min(left, cents(spent.amount)) / 100;
  return amount > 0
    ? {
        entity_id: entity.id,
        amount,
        wallet_transaction_id: spent.id,
        spent_at: spent.created_at,
      }
    : null;
}
