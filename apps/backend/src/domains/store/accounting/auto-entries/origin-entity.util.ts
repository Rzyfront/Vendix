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
    | 'dispatch_notes'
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

export interface BookBalance {
  entity_id: number;
  store_id: number | null;
  amount: number;
}

/** Suma (o resta) el valor de los asientos por libro, del más antiguo al más nuevo. */
async function totalsByBook(
  db: EntriesReader,
  organization_id: number,
  origins: Array<PostedOrigin & { sign: 1 | -1 }>,
): Promise<BookBalance[]> {
  const sources = origins.filter((origin) => origin.ids.length > 0);
  if (sources.length === 0) return [];
  const entries = await db.accounting_entries.findMany({
    where: {
      organization_id,
      status: 'posted',
      accounting_entity_id: { not: null },
      OR: sources.map(({ source_type, ids }) => ({
        source_type: Array.isArray(source_type) ? { in: source_type } : source_type,
        source_id: { in: ids },
      })),
    },
    orderBy: { id: 'asc' },
    select: {
      accounting_entity_id: true,
      store_id: true,
      source_type: true,
      source_id: true,
      total_debit: true,
    },
  });
  const books = new Map<number, BookBalance>();
  for (const entry of entries) {
    const origin = sources.find(
      ({ source_type, ids }) =>
        [source_type].flat().includes(entry.source_type!) && ids.includes(entry.source_id!),
    );
    if (!origin) continue;
    const entity_id = entry.accounting_entity_id!;
    const book = books.get(entity_id) ?? { entity_id, store_id: entry.store_id, amount: 0 };
    const cents = Math.round(book.amount * 100) +
      origin.sign * Math.round(Number(entry.total_debit) * 100);
    book.amount = cents / 100;
    books.set(entity_id, book);
  }
  return [...books.values()];
}

/** Lo que cada libro le debe al proveedor por una orden de compra. */
export async function purchaseOrderPayableByBook(
  db: PayableReader,
  params: {
    organization_id: number;
    purchase_order_id: number;
    /** El pago o castigo que se está registrando: si se repite, no se cuenta a sí mismo. */
    settling?: { source: 'purchase_payment' | 'ap_payment' | 'ap_write_off'; id: number };
  },
): Promise<Array<{ entity_id: number; store_id: number | null; owed: number }>> {
  const { organization_id, purchase_order_id } = params;
  const select = { id: true };
  const receptions = await db.purchase_order_receptions.findMany({
    where: { purchase_order_id },
    select,
  });
  const reception_ids = receptions.map((reception) => reception.id);
  const received = await totalsByBook(db, organization_id, [
    { source_type: 'purchase_order.received', ids: reception_ids, sign: 1 },
  ]);
  // Un solo libro: no hay nada que repartir.
  if (received.length <= 1) {
    return received.map(({ entity_id, store_id }) => ({
      entity_id,
      store_id,
      owed: Number.POSITIVE_INFINITY,
    }));
  }
  const [contributions, payments, ap_payments, payables, notes] = await Promise.all([
    db.purchase_vat_contributions.findMany({
      where: { organization_id, purchase_order_id },
      select,
    }),
    db.purchase_order_payments.findMany({ where: { purchase_order_id }, select }),
    db.ap_payments.findMany({
      where: {
        accounts_payable: {
          organization_id,
          source_type: 'purchase_order',
          source_id: purchase_order_id,
        },
      },
      select,
    }),
    db.accounts_payable.findMany({
      where: { organization_id, source_type: 'purchase_order', source_id: purchase_order_id },
      select,
    }),
    db.dispatch_notes.findMany({ where: { purchase_order_id }, select }),
  ]);
  const idsOf = (rows: { id: number }[], source?: string) =>
    rows
      .map((row) => row.id)
      .filter((id) => source == null || source !== params.settling?.source || id !== params.settling?.id);
  // En todos estos asientos la línea de proveedores vale el total del asiento.
  const owed = await totalsByBook(db, organization_id, [
    { source_type: 'purchase_order.received', ids: reception_ids, sign: 1 },
    { source_type: 'purchase_vat_contribution', ids: idsOf(contributions), sign: 1 },
    { source_type: 'purchase_payment.carried_in', ids: idsOf(payments, 'purchase_payment'), sign: 1 },
    { source_type: 'ap_payment.carried_in', ids: idsOf(ap_payments, 'ap_payment'), sign: 1 },
    { source_type: 'ap_write_off.carried_in', ids: idsOf(payables, 'ap_write_off'), sign: 1 },
    {
      source_type: ['purchase_order.payment', 'purchase_payment.carried_out'],
      ids: idsOf(payments, 'purchase_payment'),
      sign: -1,
    },
    {
      source_type: ['ap_payment', 'ap_payment.carried_out'],
      ids: idsOf(ap_payments, 'ap_payment'),
      sign: -1,
    },
    {
      source_type: ['ap_write_off', 'ap_write_off.carried_out'],
      ids: idsOf(payables, 'ap_write_off'),
      sign: -1,
    },
    { source_type: 'purchase_order.advance_reclass', ids: reception_ids, sign: -1 },
    { source_type: 'dispatch_note.void', ids: idsOf(notes), sign: -1 },
  ]);
  const balance = new Map(owed.map((book) => [book.entity_id, book.amount]));
  return received.map(({ entity_id, store_id }) => ({
    entity_id,
    store_id,
    owed: balance.get(entity_id) ?? 0,
  }));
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
  const books = await purchaseOrderPayableByBook(db, params);
  return (books.find((book) => book.owed > 0) ?? books[books.length - 1])?.entity_id;
}

/** Lo que cada libro tiene pagado por adelantado de una orden de compra, sin cruzar. */
export async function supplierAdvanceByBook(
  db: PayableReader,
  params: {
    organization_id: number;
    purchase_order_id: number;
    /** La que se está cruzando: si se repite el evento, sus asientos no cuentan. */
    reception_id: number;
  },
): Promise<BookBalance[]> {
  const { organization_id, purchase_order_id, reception_id } = params;
  const [payments, receptions] = await Promise.all([
    db.purchase_order_payments.findMany({
      where: { purchase_order_id },
      select: { id: true },
    }),
    db.purchase_order_receptions.findMany({
      where: { purchase_order_id, id: { not: reception_id } },
      select: { id: true },
    }),
  ]);
  const reception_ids = receptions.map((row) => row.id);
  return totalsByBook(db, organization_id, [
    {
      source_type: 'purchase_order.advance_payment',
      ids: payments.map((row) => row.id),
      sign: 1,
    },
    { source_type: 'supplier_advance.carried_in', ids: reception_ids, sign: 1 },
    {
      source_type: ['supplier_advance.carried_out', 'purchase_order.advance_reclass'],
      ids: reception_ids,
      sign: -1,
    },
  ]);
}

/**
 * Libro donde se deshace una remisión: el de su propio asiento o, si entró por una
 * orden de compra, el de esa recepción.
 */
export async function dispatchNoteEntityId(
  db: PayableReader,
  params: { organization_id: number; dispatch_note_id: number },
): Promise<number | undefined> {
  const { organization_id, dispatch_note_id } = params;
  const own = await postedOriginEntityId(db, organization_id, [
    {
      source_type: ['dispatch_note.received', 'dispatch_note.delivered'],
      ids: [dispatch_note_id],
    },
  ]);
  if (own != null) return own;
  const note = await db.dispatch_notes.findUnique({
    where: { id: dispatch_note_id },
    select: { purchase_order_id: true },
  });
  if (note?.purchase_order_id == null) return undefined;
  const { purchase_order_id } = note;
  // La recepción lleva la marca de su remisión.
  const receptions = await db.purchase_order_receptions.findMany({
    where: { purchase_order_id, notes: { contains: `[DN-RCP#${dispatch_note_id}]` } },
    select: { id: true },
  });
  return (
    (await postedOriginEntityId(db, organization_id, [
      { source_type: 'purchase_order.received', ids: receptions.map((row) => row.id) },
    ])) ?? purchaseOrderPayableEntityId(db, { organization_id, purchase_order_id })
  );
}

/** Saldo por pagar (crédito − débito) de unas cuentas en un libro. */
export async function payableBalance(
  db: Pick<Prisma.TransactionClient, 'accounting_entry_lines'>,
  params: {
    accounting_entity_id: number;
    account_ids: number[];
    /** Solo lo de esa tienda, más lo que no dice de qué tienda es. */
    store_id?: number;
  },
): Promise<number> {
  const { accounting_entity_id, account_ids, store_id } = params;
  const { _sum } = await db.accounting_entry_lines.aggregate({
    where: {
      account_id: { in: account_ids },
      entry: { accounting_entity_id, status: 'posted' },
      ...(store_id != null && {
        OR: [
          { store_id },
          { store_id: null, entry: { OR: [{ store_id }, { store_id: null }] } },
        ],
      }),
    },
    _sum: { credit_amount: true, debit_amount: true },
  });
  return Number(_sum.credit_amount ?? 0) - Number(_sum.debit_amount ?? 0);
}

/**
 * El otro libro donde un empleado puede tener prestaciones: el de su tienda si se
 * liquida en la organización, o el de la organización si se liquida en su tienda.
 */
export async function previousProvisionBook(
  db: Pick<Prisma.TransactionClient, 'accounting_entities' | 'payroll_settlements'>,
  params: {
    organization_id: number;
    settlement_id: number;
    store_id?: number;
    accounting_entity_id: number;
  },
): Promise<{ entity_id: number; store_id: number; of_organization: boolean } | null> {
  const { organization_id, accounting_entity_id } = params;
  const [current, settlement] = await Promise.all([
    db.accounting_entities.findFirst({
      where: { id: accounting_entity_id, organization_id },
      select: { store_id: true },
    }),
    db.payroll_settlements.findFirst({
      where: { id: params.settlement_id, organization_id },
      select: {
        employee: {
          select: {
            employee_stores: {
              orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
              take: 1,
              select: { store_id: true },
            },
          },
        },
      },
    }),
  ]);
  if (!current) return null;
  const store_id =
    current.store_id ??
    settlement?.employee.employee_stores[0]?.store_id ??
    params.store_id;
  if (store_id == null) return null;
  const of_organization = current.store_id != null;
  const book = await db.accounting_entities.findFirst({
    where: {
      organization_id,
      is_active: true,
      ...(of_organization
        ? { store_id: null, fiscal_scope: 'ORGANIZATION' as const }
        : { store_id, fiscal_scope: 'STORE' as const }),
    },
    select: { id: true },
  });
  return book ? { entity_id: book.id, store_id, of_organization } : null;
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

type WalletReader = EntriesReader &
  Pick<
    Prisma.TransactionClient,
    | 'accounting_entities'
    | 'fiscal_scope_audit_log'
    | 'invoices'
    | 'layaway_payments'
    | 'lodging_deposits'
    | 'lodging_reservation_payments'
    | 'payments'
    | 'refunds'
    | 'service_deposits'
    | 'wallet_transactions'
  >;

/**
 * Libro de un movimiento de la billetera que deshace o aplica algo ya
 * registrado: el de ese documento, aunque sea posterior al cambio de modo.
 * `null`: recargas, ajustes y pagos, que van al libro vigente.
 */
async function walletMovementEntityId(
  db: WalletReader,
  organization_id: number,
  movement: { id: number; reference_type: string | null; reference_id: number | null },
): Promise<number | null> {
  const { id, reference_type, reference_id } = movement;
  if (reference_type === 'layaway_cancel_refund' && reference_id != null) {
    return (await layawayEntityId(db, { organization_id, plan_id: reference_id })) ?? null;
  }
  if (reference_type === 'refund' && reference_id != null) {
    const posted = await postedOriginEntityId(db, organization_id, [
      { source_type: ['refund.completed', 'refund.reclassification'], ids: [reference_id] },
    ]);
    if (posted != null) return posted;
    const refund = await db.refunds.findUnique({
      where: { id: reference_id },
      select: { order_id: true },
    });
    return refund
      ? ((await orderSaleEntityId(db, { organization_id, order_id: refund.order_id })) ?? null)
      : null;
  }
  if (reference_type === 'service_deposit') {
    const deposit = await db.service_deposits.findUnique({
      where: { wallet_transaction_id: id },
      select: { store_id: true, booking_id: true, session_id: true },
    });
    return deposit
      ? ((await serviceDepositEntityId(db, { organization_id, ...deposit })) ?? null)
      : null;
  }
  if (reference_type === 'lodging_deposit' && reference_id != null) {
    return (
      (await lodgingReservationEntityId(db, {
        organization_id,
        reservation_id: reference_id,
      })) ?? null
    );
  }
  if (reference_type === 'loyalty_reward' && reference_id != null) {
    // El premio y su retiro están en el mismo libro.
    return (
      (await postedOriginEntityId(db, organization_id, [
        { source_type: 'loyalty.credit_granted', ids: [reference_id] },
      ])) ?? null
    );
  }
  return null;
}

/**
 * ¿La organización cambió alguna vez de modo fiscal? Si no, todo está en un solo
 * libro y no hay nada que cruzar.
 */
export async function hasPreviousBooks(
  db: Pick<Prisma.TransactionClient, 'fiscal_scope_audit_log'>,
  organization_id: number,
): Promise<boolean> {
  const change = await db.fiscal_scope_audit_log.findFirst({
    where: { organization_id },
    select: { id: true },
  });
  return change != null;
}

/**
 * De qué libro sale cada parte de un uso de la billetera cuando la organización
 * ya cambió de modo, en cualquiera de los dos sentidos. Sigue cada movimiento:
 * lo que había antes del primer cambio está en el libro de entonces; lo que entra
 * después, en el vigente de ese día, salvo que devuelva algo registrado en otro
 * (un separé, una venta). Primero se gasta lo que quedó en el libro que ya no es
 * el vigente. `null`: nada que cruzar entre libros.
 */
export async function walletSpendByBook(
  db: WalletReader,
  params: {
    organization_id: number;
    store_id: number;
    usage:
      | { payment_id: number }
      | {
          wallet_id: number;
          amount: number;
          /** Sin él se toma el último uso de ese valor. */
          wallet_transaction_id?: number;
        };
  },
): Promise<{
  wallet_transaction_id: number;
  spent_at: Date;
  parts: Array<{ entity_id: number; amount: number }>;
} | null> {
  const { organization_id, store_id, usage } = params;
  const changes = await db.fiscal_scope_audit_log.findMany({
    where: { organization_id },
    orderBy: { id: 'asc' },
    select: { previous_value: true, new_value: true, changed_at: true },
  });
  if (changes.length === 0) return null;
  const [first] = changes;
  const spent = await db.wallet_transactions.findFirst({
    where: {
      type: 'debit',
      state: 'completed',
      created_at: { gte: first.changed_at },
      wallet: { store_id, organization_id },
      ...('payment_id' in usage
        ? { reference_type: 'payment', reference_id: usage.payment_id }
        : {
            wallet_id: usage.wallet_id,
            amount: usage.amount,
            ...(usage.wallet_transaction_id != null && { id: usage.wallet_transaction_id }),
          }),
    },
    orderBy: { id: 'desc' },
    select: { id: true, wallet_id: true, amount: true, created_at: true },
  });
  if (!spent) return null;
  const [last_before, movements, entities] = await Promise.all([
    db.wallet_transactions.findFirst({
      where: {
        wallet_id: spent.wallet_id,
        state: 'completed',
        created_at: { lt: first.changed_at },
      },
      orderBy: { id: 'desc' },
      select: { balance_after: true },
    }),
    db.wallet_transactions.findMany({
      where: {
        wallet_id: spent.wallet_id,
        type: { in: ['credit', 'debit'] },
        state: 'completed',
        created_at: { gte: first.changed_at },
        id: { lt: spent.id },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        type: true,
        amount: true,
        reference_type: true,
        reference_id: true,
        created_at: true,
      },
    }),
    db.accounting_entities.findMany({
      where: {
        organization_id,
        is_active: true,
        OR: [
          { store_id, fiscal_scope: 'STORE' },
          { store_id: null, fiscal_scope: 'ORGANIZATION' },
        ],
      },
      select: { id: true, store_id: true },
    }),
  ]);
  const store_book = entities.find((entity) => entity.store_id != null)?.id;
  const organization_book = entities.find((entity) => entity.store_id == null)?.id;
  if (store_book == null || organization_book == null) return null;

  const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);
  const bookOf = (scope: string) =>
    scope === 'ORGANIZATION' ? organization_book : store_book;
  const otherThan = (book: number) =>
    book === store_book ? organization_book : store_book;
  /** Libro vigente en ese momento. */
  const currentAt = (at: Date) =>
    bookOf(
      changes.filter((change) => change.changed_at <= at).pop()?.new_value ??
        first.previous_value,
    );
  const left = new Map<number, number>([
    [store_book, 0],
    [organization_book, 0],
  ]);
  const add = (book: number, amount: number) =>
    left.set(book, Math.max(0, left.get(book)! + amount));
  /** Gasta `amount`: primero lo del libro que ya no es el vigente. */
  const spend = (amount: number, at: Date) => {
    const current = currentAt(at);
    const previous = otherThan(current);
    const from_previous = Math.min(left.get(previous)!, amount);
    add(previous, -from_previous);
    add(current, from_previous - amount);
    return [
      { entity_id: previous, amount: from_previous / 100 },
      { entity_id: current, amount: (amount - from_previous) / 100 },
    ];
  };

  add(bookOf(first.previous_value), cents(last_before?.balance_after));
  for (const movement of movements) {
    const amount = cents(movement.amount);
    const own_book = await walletMovementEntityId(db, organization_id, movement);
    if (own_book != null && left.has(own_book)) {
      add(own_book, movement.type === 'credit' ? amount : -amount);
    } else if (movement.type === 'credit') {
      add(currentAt(movement.created_at), amount);
    } else {
      spend(amount, movement.created_at);
    }
  }
  return {
    wallet_transaction_id: spent.id,
    spent_at: spent.created_at,
    parts: spend(cents(spent.amount), spent.created_at),
  };
}
