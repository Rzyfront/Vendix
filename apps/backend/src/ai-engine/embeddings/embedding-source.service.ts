import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import { tokenizeInternal } from '../../common/utils/search-text.util';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';

/**
 * The entity kinds `semantic_search` can answer over.
 *
 * Exported because the tool's own `enum` has to match exactly: offering a type
 * nothing indexes makes the model pick it, spend an iteration, and answer "no
 * encontré nada" about a record that exists.
 */
export const EMBEDDABLE_ENTITY_TYPES = [
  'product',
  'customer',
  'order',
  'supplier',
  'expense',
] as const;

export type EmbeddableEntityType = (typeof EMBEDDABLE_ENTITY_TYPES)[number];

export function isEmbeddableEntityType(
  value: string,
): value is EmbeddableEntityType {
  return (EMBEDDABLE_ENTITY_TYPES as readonly string[]).includes(value);
}

export interface EmbeddingSourceStore {
  store_id: number;
  organization_id: number;
}

export interface EmbeddingSourceRecord {
  id: number;
  content: string;
}

export interface EmbeddingSourcePage {
  /** Only these records. */
  ids?: number[];
  /** Newest first, below this id (keyset pagination). */
  before_id?: number;
  /** Every word has to appear in some field (normal search). */
  words?: string[];
  take: number;
}

const joinParts = (parts: Array<string | null | undefined>): string =>
  parts.filter(Boolean).join('. ');

const fullName = (person: {
  first_name?: string | null;
  last_name?: string | null;
}): string => `${person.first_name ?? ''} ${person.last_name ?? ''}`.trim();

/** Fingerprint of a text; `md5(content)` in Postgres gives the same value. */
export function contentFingerprint(content: string): string {
  return createHash('md5').update(content, 'utf8').digest('hex');
}

/**
 * QUI-1478: what belongs in the search index and with which text. The ONLY
 * place that decides it, for the event, the backfill and the daily comparison:
 * with one text per route the comparison would find differences forever.
 *
 * Reads through `GlobalPrismaService` because it runs outside a request; the
 * tenant boundary is the explicit `store_id`/`organization_id` of each query.
 */
@Injectable()
export class EmbeddingSourceService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  /** The store with its organization, read from the store itself. */
  async storeOf(storeId: number): Promise<EmbeddingSourceStore | null> {
    if (!Number.isSafeInteger(storeId) || storeId <= 0) return null;
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { id: true, organization_id: true },
    });
    return store
      ? { store_id: store.id, organization_id: store.organization_id }
      : null;
  }

  /** Text of one record, or `null` when it does not belong in the index. */
  async contentOf(
    store: EmbeddingSourceStore,
    type: EmbeddableEntityType,
    id: number,
  ): Promise<string | null> {
    const [record] = await this.page(store, type, { ids: [id], take: 1 });
    return record?.content.trim() ? record.content : null;
  }

  async page(
    store: EmbeddingSourceStore,
    type: EmbeddableEntityType,
    page: EmbeddingSourcePage,
  ): Promise<EmbeddingSourceRecord[]> {
    switch (type) {
      case 'product':
        return this.products(store, page);
      case 'customer':
        return this.customers(store, page);
      case 'order':
        return this.orders(store, page);
      case 'supplier':
        return this.suppliers(store, page);
      case 'expense':
        return this.expenses(store, page);
    }
  }

  /**
   * Normal search by words, for when the smart one is not available. Reads the
   * records themselves, so it also finds what was never indexed.
   */
  async searchByWords(
    store: EmbeddingSourceStore,
    query: string,
    types: readonly EmbeddableEntityType[],
    limit: number,
  ): Promise<
    Array<{ entity_type: string; entity_id: number; content: string }>
  > {
    const folded = tokenizeInternal(query);
    const found = await this.searchWords(store, folded, types, limit);
    // The database compares accents: «café» as typed, if «cafe» found nothing.
    const typed = query
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((word) => word.length > 1)
      .slice(0, 6);
    if (found.length > 0 || typed.every((word) => folded.includes(word)))
      return found;
    return this.searchWords(store, typed, types, limit);
  }

  private async searchWords(
    store: EmbeddingSourceStore,
    words: string[],
    types: readonly EmbeddableEntityType[],
    limit: number,
  ): Promise<
    Array<{ entity_type: string; entity_id: number; content: string }>
  > {
    if (words.length === 0) return [];
    const found: Array<{
      entity_type: string;
      entity_id: number;
      content: string;
    }> = [];
    for (const type of types) {
      if (found.length >= limit) break;
      const records = await this.page(store, type, {
        words,
        take: limit - found.length,
      });
      found.push(
        ...records.map((record) => ({
          entity_type: type,
          entity_id: record.id,
          content: record.content,
        })),
      );
    }
    return found;
  }

  private idFilter(page: EmbeddingSourcePage): { id?: Prisma.IntFilter } {
    if (page.ids) return { id: { in: page.ids } };
    return page.before_id ? { id: { lt: page.before_id } } : {};
  }

  private async products(
    store: EmbeddingSourceStore,
    page: EmbeddingSourcePage,
  ): Promise<EmbeddingSourceRecord[]> {
    const products = await this.prisma.products.findMany({
      where: {
        ...this.idFilter(page),
        store_id: store.store_id,
        state: { not: 'archived' },
        ...(page.words && {
          AND: page.words.map((word) => {
            const has = contains(word);
            return { OR: [{ name: has }, { description: has }, { sku: has }] };
          }),
        }),
      },
      orderBy: { id: 'desc' },
      take: page.take,
      select: {
        id: true,
        name: true,
        description: true,
        product_categories: {
          orderBy: { category_id: 'asc' },
          select: { categories: { select: { name: true } } },
        },
      },
    });
    return products.map((product) => {
      const categories = product.product_categories
        .map((link) => link.categories?.name)
        .filter(Boolean);
      return {
        id: product.id,
        content: joinParts([
          product.name,
          product.description,
          categories.length ? `Category: ${categories.join(', ')}` : '',
        ]),
      };
    });
  }

  /**
   * Customers are reached through the store membership and the `customer` role,
   * the same predicate as the customer tools: `users` has no `store_id`.
   */
  private async customers(
    store: EmbeddingSourceStore,
    page: EmbeddingSourcePage,
  ): Promise<EmbeddingSourceRecord[]> {
    const customers = await this.prisma.users.findMany({
      where: {
        ...this.idFilter(page),
        store_users: { some: { store_id: store.store_id } },
        user_roles: { some: { roles: { name: 'customer' } } },
        ...(page.words && {
          AND: page.words.map((word) => {
            const has = contains(word);
            return {
              OR: [
                { first_name: has },
                { last_name: has },
                { email: has },
                { phone: has },
                { document_number: has },
              ],
            };
          }),
        }),
      },
      orderBy: { id: 'desc' },
      take: page.take,
      select: {
        id: true,
        first_name: true,
        last_name: true,
        email: true,
        phone: true,
        document_number: true,
      },
    });
    return customers.map((customer) => ({
      id: customer.id,
      content: joinParts([
        fullName(customer),
        customer.email,
        customer.phone,
        customer.document_number ? `Documento ${customer.document_number}` : '',
      ]),
    }));
  }

  /**
   * What was bought and by whom. Ten lines at most: a wholesale order can carry
   * hundreds and the tail adds no discriminating power.
   */
  private async orders(
    store: EmbeddingSourceStore,
    page: EmbeddingSourcePage,
  ): Promise<EmbeddingSourceRecord[]> {
    const orders = await this.prisma.orders.findMany({
      where: {
        ...this.idFilter(page),
        store_id: store.store_id,
        ...(page.words && {
          AND: page.words.map((word) => {
            const has = contains(word);
            return {
              OR: [
                { order_number: has },
                { users: { is: { first_name: has } } },
                { users: { is: { last_name: has } } },
                { order_items: { some: { product_name: has } } },
              ],
            };
          }),
        }),
      },
      orderBy: { id: 'desc' },
      take: page.take,
      select: {
        id: true,
        order_number: true,
        grand_total: true,
        users: { select: { first_name: true, last_name: true } },
        order_items: {
          take: 10,
          // A stable order: the same order must always give the same text.
          orderBy: { id: 'asc' },
          select: { product_name: true, quantity: true },
        },
      },
    });
    return orders.map((order) => {
      const customer = order.users ? fullName(order.users) : '';
      return {
        id: order.id,
        content: joinParts([
          `Orden ${order.order_number}`,
          customer ? `Cliente ${customer}` : '',
          order.order_items
            .map((item) => `${item.quantity} x ${item.product_name}`)
            .join(', '),
          `Total ${order.grand_total}`,
        ]),
      };
    });
  }

  /**
   * Suppliers of the store and those of the whole organization
   * (`store_id: null`): the index is per store, and a supplier the store can
   * buy from has to be findable from it.
   */
  private async suppliers(
    store: EmbeddingSourceStore,
    page: EmbeddingSourcePage,
  ): Promise<EmbeddingSourceRecord[]> {
    const suppliers = await this.prisma.suppliers.findMany({
      where: {
        ...this.idFilter(page),
        organization_id: store.organization_id,
        state: { not: 'archived' },
        AND: [
          { OR: [{ store_id: store.store_id }, { store_id: null }] },
          ...(page.words ?? []).map((word) => {
            const has = contains(word);
            return {
              OR: [
                { name: has },
                { contact_person: has },
                { email: has },
                { phone: has },
                { tax_id: has },
                { notes: has },
              ],
            };
          }),
        ],
      },
      orderBy: { id: 'desc' },
      take: page.take,
      select: {
        id: true,
        name: true,
        contact_person: true,
        email: true,
        phone: true,
        tax_id: true,
        notes: true,
      },
    });
    return suppliers.map((supplier) => ({
      id: supplier.id,
      content: joinParts([
        supplier.name,
        supplier.contact_person,
        supplier.email,
        supplier.phone,
        supplier.tax_id ? `NIT ${supplier.tax_id}` : '',
        supplier.notes,
      ]),
    }));
  }

  /**
   * Expenses once approved: a draft is not yet a fact about the business, and
   * indexing it would let "¿cuánto llevo en arriendo?" match it.
   */
  private async expenses(
    store: EmbeddingSourceStore,
    page: EmbeddingSourcePage,
  ): Promise<EmbeddingSourceRecord[]> {
    const expenses = await this.prisma.expenses.findMany({
      where: {
        ...this.idFilter(page),
        store_id: store.store_id,
        state: { in: ['approved', 'paid'] },
        ...(page.words && {
          AND: page.words.map((word) => {
            const has = contains(word);
            return {
              OR: [
                { description: has },
                { notes: has },
                { expense_categories: { is: { name: has } } },
              ],
            };
          }),
        }),
      },
      orderBy: { id: 'desc' },
      take: page.take,
      select: {
        id: true,
        description: true,
        amount: true,
        notes: true,
        expense_categories: { select: { name: true } },
      },
    });
    return expenses.map((expense) => ({
      id: expense.id,
      content: joinParts([
        expense.description ?? 'Gasto',
        expense.expense_categories?.name
          ? `Categoría ${expense.expense_categories.name}`
          : '',
        expense.notes,
        `Monto ${expense.amount}`,
      ]),
    }));
  }
}

function contains(word: string): {
  contains: string;
  mode: Prisma.QueryMode;
} {
  return { contains: word, mode: 'insensitive' };
}
