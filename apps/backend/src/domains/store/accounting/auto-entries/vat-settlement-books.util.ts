import type { Prisma } from '@prisma/client';

import { sameIssuerEntityIds } from '../../invoicing/utils/same-issuer-numbering.util';

/**
 * QUI-1451 · En qué libro quedó el IVA de una declaración.
 *
 * La declaración de la organización suma lo que sus tiendas facturaron antes de
 * cambiar de modo, pero ese IVA está en el libro de cada tienda. Aquí se reparte
 * lo declarado por libro, según el asiento de cada documento; lo que no tiene
 * asiento en una tienda es de la entidad que declara.
 */
export interface VatBookShare {
  entity_id: number;
  store_id: number;
  generated: number;
  deductible: number;
}

type VatBooksReader = Pick<
  Prisma.TransactionClient,
  | 'accounting_entities'
  | 'accounting_entries'
  | 'invoices'
  | 'payments'
  | 'received_tax_effects'
  | 'refunds'
  | 'tax_declaration_lines'
>;

const CHUNK = 5000;

async function inChunks<Row>(
  ids: number[],
  read: (chunk: number[]) => Promise<Row[]>,
): Promise<Row[]> {
  const rows: Row[] = [];
  const unique = [...new Set(ids)];
  for (let start = 0; start < unique.length; start += CHUNK) {
    rows.push(...(await read(unique.slice(start, start + CHUNK))));
  }
  return rows;
}

/** Documento → entidad de su asiento más antiguo. */
async function postedEntities(
  db: VatBooksReader,
  organization_id: number,
  source_types: string[],
  ids: number[],
): Promise<Map<number, number>> {
  const entries = await inChunks(ids, (chunk) =>
    db.accounting_entries.findMany({
      where: {
        organization_id,
        status: 'posted',
        accounting_entity_id: { not: null },
        source_type: { in: source_types },
        source_id: { in: chunk },
      },
      orderBy: { id: 'asc' },
      select: { source_id: true, accounting_entity_id: true },
    }),
  );
  const found = new Map<number, number>();
  for (const { source_id, accounting_entity_id } of entries) {
    if (!found.has(source_id!)) found.set(source_id!, accounting_entity_id!);
  }
  return found;
}

/** Pedido → entidad donde se registró su venta (`orderSaleEntityId`, por lote). */
async function orderEntities(
  db: VatBooksReader,
  organization_id: number,
  order_ids: number[],
): Promise<Map<number, number>> {
  const [invoices, payments, sales] = await Promise.all([
    inChunks(order_ids, (chunk) =>
      db.invoices.findMany({
        where: {
          organization_id,
          order_id: { in: chunk },
          invoice_type: { not: 'credit_note' },
        },
        select: { id: true, order_id: true },
      }),
    ),
    inChunks(order_ids, (chunk) =>
      db.payments.findMany({
        where: { order_id: { in: chunk } },
        orderBy: { id: 'asc' },
        select: { id: true, order_id: true },
      }),
    ),
    postedEntities(
      db,
      organization_id,
      ['credit_sale.created', 'lodging.folio_sale', 'order.zero_total_sale'],
      order_ids,
    ),
  ]);
  const [invoiced, collected] = await Promise.all([
    postedEntities(db, organization_id, ['invoice.validated'], invoices.map((row) => row.id)),
    postedEntities(
      db,
      organization_id,
      [
        'payment.received',
        'financial_account.payment_revenue',
        'financial_account.payment_receivable',
      ],
      payments.map((row) => row.id),
    ),
  ]);
  const found = new Map(sales);
  for (const [rows, entities] of [
    [invoices, invoiced],
    [payments, collected],
  ] as const) {
    for (const { id, order_id } of rows) {
      const entity = entities.get(id);
      if (order_id != null && entity != null && !found.has(order_id)) {
        found.set(order_id, entity);
      }
    }
  }
  return found;
}

/** Lo declarado que está en libros de tiendas con el mismo NIT. */
export async function vatSharesOfStoreBooks(
  db: VatBooksReader,
  params: {
    organization_id: number;
    declaration_id: number;
    accounting_entity_id: number;
  },
): Promise<VatBookShare[]> {
  const { organization_id, declaration_id, accounting_entity_id } = params;
  const same_nit = (
    await sameIssuerEntityIds(db, { organization_id, accounting_entity_id })
  ).filter((id) => id !== accounting_entity_id);
  if (same_nit.length === 0) return [];
  const books = await db.accounting_entities.findMany({
    where: {
      id: { in: same_nit },
      organization_id,
      store_id: { not: null },
      is_active: true,
    },
    orderBy: { id: 'asc' },
    select: { id: true, store_id: true },
  });
  if (books.length === 0) return [];

  const lines = await db.tax_declaration_lines.findMany({
    where: { declaration_id, line_type: { in: ['vat_generated', 'vat_deductible'] } },
    select: { line_type: true, source_type: true, source_id: true, tax_amount: true },
  });
  const idsOf = (source_type: string) =>
    lines
      .filter((line) => line.source_type === source_type && line.source_id != null)
      .map((line) => line.source_id!);
  const invoice_ids = idsOf('invoice');
  const refund_ids = idsOf('refund');
  const [invoices, refunds, effects] = await Promise.all([
    inChunks(invoice_ids, (chunk) =>
      db.invoices.findMany({
        where: { organization_id, id: { in: chunk } },
        select: { id: true, order_id: true, accounting_entity_id: true },
      }),
    ),
    inChunks(refund_ids, (chunk) =>
      db.refunds.findMany({
        where: { id: { in: chunk } },
        select: { id: true, order_id: true },
      }),
    ),
    inChunks(idsOf('received_tax_effect'), (chunk) =>
      db.received_tax_effects.findMany({
        where: { organization_id, id: { in: chunk } },
        select: { id: true, accounting_entity_id: true },
      }),
    ),
  ]);
  const [invoice_entries, refund_entries, orders] = await Promise.all([
    postedEntities(
      db,
      organization_id,
      ['invoice.validated', 'credit_note.accepted', 'support_document.accepted'],
      invoice_ids,
    ),
    postedEntities(db, organization_id, ['refund.completed', 'return_order.refund'], refund_ids),
    orderEntities(db, organization_id, [
      ...idsOf('order'),
      ...refunds.map((row) => row.order_id),
      ...invoices.flatMap((row) => (row.order_id != null ? [row.order_id] : [])),
    ]),
  ]);
  const invoice_by_id = new Map(invoices.map((row) => [row.id, row]));
  const refund_order = new Map(refunds.map((row) => [row.id, row.order_id]));
  const effect_entity = new Map(effects.map((row) => [row.id, row.accounting_entity_id]));
  const entityOf = (source_type: string | null, id: number) => {
    if (source_type === 'invoice') {
      const invoice = invoice_by_id.get(id);
      return (
        invoice_entries.get(id) ??
        (invoice?.order_id != null ? orders.get(invoice.order_id) : undefined) ??
        invoice?.accounting_entity_id
      );
    }
    if (source_type === 'order') return orders.get(id);
    if (source_type === 'refund') {
      return refund_entries.get(id) ?? orders.get(refund_order.get(id) ?? 0);
    }
    return source_type === 'received_tax_effect' ? effect_entity.get(id) : undefined;
  };

  const cents = new Map(books.map((book) => [book.id, { generated: 0, deductible: 0 }]));
  for (const line of lines) {
    const entity = line.source_id != null ? entityOf(line.source_type, line.source_id) : null;
    const book = entity != null ? cents.get(entity) : undefined;
    if (!book) continue;
    const amount = Math.round(Number(line.tax_amount ?? 0) * 100);
    if (line.line_type === 'vat_generated') book.generated += amount;
    else book.deductible += amount;
  }
  return books
    .map((book) => ({
      entity_id: book.id,
      store_id: book.store_id!,
      generated: cents.get(book.id)!.generated / 100,
      deductible: cents.get(book.id)!.deductible / 100,
    }))
    .filter((share) => share.generated !== 0 || share.deductible !== 0);
}
