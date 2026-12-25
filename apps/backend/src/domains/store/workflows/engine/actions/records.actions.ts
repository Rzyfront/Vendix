import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { CustomersService } from '../../../customers/customers.service';
import { ProductsService } from '../../../products/products.service';
import { ProductQueryDto } from '../../../products/dto';
import { ProductState } from '../../../products/dto/product-enums';
import { OrdersService } from '../../../orders/orders.service';
import { OrderQueryDto } from '../../../orders/dto/order-query.dto';
import { SuppliersService } from '../../../inventory/suppliers/suppliers.service';
import { SupplierQueryDto } from '../../../inventory/suppliers/dto/supplier-query.dto';
import { StockLevelsService } from '../../../inventory/stock-levels/stock-levels.service';
import { StockLevelQueryDto } from '../../../inventory/stock-levels/dto/stock-level-query.dto';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
  must,
  validated,
} from './workflow-action.types';

export const RECORDS_DEFAULT_LIMIT = 5;
export const RECORDS_MAX_LIMIT = 20;

/** One projected row: a small closed set of lower_snake_case columns. */
export type RecordRow = Record<string, string | number | null>;

export interface StockTotals {
  product_id: number;
  available: number;
  on_hand: number;
  reserved: number;
}

const FIRST_PATH = /^first\.([a-z][a-z0-9_]{0,59})$/;

/**
 * Values for the declared `output` fields (field <- path) of a search:
 * `count`, `ids` (comma separated), `items` (JSON text) and `first.<column>`
 * (column of the first row; skipped without rows or without that column).
 */
export function recordsOutput(
  output: Record<string, string> | undefined,
  items: RecordRow[],
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [field, path] of Object.entries(output ?? {})) {
    if (path === 'count') fields[field] = items.length;
    else if (path === 'ids') fields[field] = items.map((row) => row.id).join(',');
    else if (path === 'items') fields[field] = JSON.stringify(items);
    else {
      const column = FIRST_PATH.exec(path)?.[1];
      const first = items[0];
      if (column && first && Object.prototype.hasOwnProperty.call(first, column)) {
        fields[field] = first[column];
      }
    }
  }
  return fields;
}

/** Values for the declared `output` fields of a stock query. */
export function stockOutput(
  output: Record<string, string> | undefined,
  totals: StockTotals,
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [field, path] of Object.entries(output ?? {})) {
    if (path === 'available' || path === 'on_hand' || path === 'reserved') {
      fields[field] = totals[path];
    }
  }
  return fields;
}

const num = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const text = (value: unknown): string | null =>
  value === null || value === undefined || value === '' ? null : String(value);

const rowsOf = (result: unknown): Array<Record<string, unknown>> => {
  const data = (result as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
};

/** Name of a customer: person name, else legal name. */
function customerName(row: Record<string, unknown>): string | null {
  const person = [row.first_name, row.last_name]
    .map((part) => text(part))
    .filter(Boolean)
    .join(' ');
  return person || text(row.legal_name);
}

function dateOnly(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function paymentStatus(row: Record<string, unknown>): string {
  const total = num(row.grand_total);
  const paid = num(row.total_paid);
  if (paid <= 0) return 'unpaid';
  return paid >= total ? 'paid' : 'partial';
}

/**
 * QUI-1225 (F3): record searches as nodes and AI tools. Each one runs the same
 * domain service as the screen, as the publisher of the flow, and projects the
 * rows to a few safe columns. Read only.
 */
@Injectable()
export class WorkflowRecordsActions implements WorkflowActionGroup {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly customers: CustomersService,
    private readonly products: ProductsService,
    private readonly orders: OrdersService,
    private readonly suppliers: SuppliersService,
    private readonly stockLevels: StockLevelsService,
  ) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.customer.find': (ctx) => this.findCustomers(ctx),
    'vendix.product.find': (ctx) => this.findProducts(ctx),
    'vendix.order.find': (ctx) => this.findOrders(ctx),
    'vendix.supplier.find': (ctx) => this.findSuppliers(ctx),
    'vendix.inventory.get_stock': (ctx) => this.getStock(ctx),
  };

  private limitOf(value: number | undefined): number {
    return Math.min(value ?? RECORDS_DEFAULT_LIMIT, RECORDS_MAX_LIMIT);
  }

  private searchResult(
    ctx: WorkflowActionContext,
    rows: Array<Record<string, unknown>>,
    project: (row: Record<string, unknown>) => RecordRow,
    limit: number,
    notForAi: readonly string[] = [],
  ): WorkflowActionResult {
    const items = rows.slice(0, limit).map(project);
    const first = items[0]?.id;
    const forAi = notForAi.length
      ? items.map((item) =>
          Object.fromEntries(Object.entries(item).filter(([k]) => !notForAi.includes(k))),
        )
      : items;
    return {
      record_id: typeof first === 'number' ? first : null,
      fields: recordsOutput(ctx.output, items),
      data: { count: items.length, items: forAi },
    };
  }

  private async findCustomers(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.customer.find', ctx.map);
    const search = input.text('search', 200);
    const tagId = input.id('tag_id');
    const limit = this.limitOf(input.int('limit'));
    const result = await ctx.asPublisher(() =>
      this.customers.findAll(ctx.instance.store_id, {
        ...(search && { search }),
        ...(tagId !== undefined && { tag_ids: [tagId] }),
        page: 1,
        limit,
      }),
    );
    return this.searchResult(ctx, rowsOf(result), (row) => ({
      id: num(row.id),
      name: customerName(row),
      email: text(row.email),
      phone: text(row.phone),
      document_number: text(row.document_number),
      // Review r2 H11: the identity document stays for the node's fields
      // but never reaches the AI step (until QUI-1215 scopes the search to
      // the conversation's customer); name, email and phone let it contact.
    }), limit, ['document_number']);
  }

  private async findProducts(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.product.find', ctx.map);
    const search = input.text('search', 200);
    const categoryId = input.id('category_id');
    const limit = this.limitOf(input.int('limit'));
    const query = validated(ProductQueryDto, {
      ...(search && { search }),
      ...(categoryId !== undefined && { category_id: categoryId }),
      state: ProductState.ACTIVE,
      is_sellable: true,
      include_stock: true,
      page: 1,
      limit,
    });
    const result = await ctx.asPublisher(() => this.products.findAll(query));
    return this.searchResult(ctx, rowsOf(result), (row) => ({
      id: num(row.id),
      name: text(row.name),
      sku: text(row.sku),
      price: num(row.final_price ?? row.base_price),
      stock: row.stock_quantity === undefined ? null : num(row.stock_quantity),
    }), limit);
  }

  private async findOrders(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.order.find', ctx.map);
    const search = input.text('search', 100);
    const customerId = input.id('customer_id');
    const status = input.enum<string>('status');
    const dateFrom = input.date('date_from');
    const dateTo = input.date('date_to');
    const limit = this.limitOf(input.int('limit'));
    const query = validated(OrderQueryDto, {
      ...(search && { search }),
      ...(customerId !== undefined && { customer_id: customerId }),
      ...(status && { status }),
      ...(dateFrom && { date_from: dateFrom }),
      ...(dateTo && { date_to: dateTo }),
      page: 1,
      limit,
    });
    const result = await ctx.asPublisher(() => this.orders.findAll(query));
    return this.searchResult(ctx, rowsOf(result), (row) => ({
      id: num(row.id),
      order_number: text(row.order_number),
      status: text(row.state),
      payment_status: paymentStatus(row),
      grand_total: num(row.grand_total),
      customer_id: row.customer_id == null ? null : num(row.customer_id),
      created_at: dateOnly(row.created_at),
    }), limit);
  }

  private async findSuppliers(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.supplier.find', ctx.map);
    const search = input.text('search', 200);
    const limit = this.limitOf(input.int('limit'));
    const query = validated(SupplierQueryDto, {
      ...(search && { search }),
      page: 1,
      limit,
    });
    const result = await ctx.asPublisher(() => this.suppliers.findAll(query));
    return this.searchResult(ctx, rowsOf(result), (row) => ({
      id: num(row.id),
      name: text(row.name),
      tax_id: text(row.tax_id),
      email: text(row.email),
      phone: text(row.phone),
    }), limit);
  }

  /**
   * Units of a product as the stock screen reads them (scoped locations only).
   * With a variant, only its rows; without one, the variant rows when the
   * product has any (never base + variants twice), else the base rows.
   */
  private async getStock(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.inventory.get_stock', ctx.map);
    const productId = must(input.id('product_id'), 'product_id');
    const variantId = input.id('product_variant_id');
    const locationId = input.id('location_id');

    const rows = await ctx.asPublisher(async () => {
      const product = await this.prisma.products.findFirst({
        where: { id: productId },
        select: { id: true },
      });
      if (!product) {
        throw new WorkflowActionInputError(`El producto ${productId} no existe en esta tienda`);
      }
      // A variant of another product would sum no rows and read as «agotado».
      if (variantId !== undefined) {
        const variant = await this.prisma.product_variants.findFirst({
          where: { id: variantId, product_id: productId },
          select: { id: true },
        });
        if (!variant) {
          throw new WorkflowActionInputError(
            `La variante ${variantId} no es del producto ${productId}.`,
          );
        }
      }
      const query = validated(StockLevelQueryDto, {
        ...(locationId !== undefined && { location_id: locationId }),
      });
      return (await this.stockLevels.findByProduct(productId, query)) as unknown as Array<
        Record<string, unknown>
      >;
    });

    const byVariant = rows.filter((row) => row.product_variant_id != null);
    const used =
      variantId !== undefined
        ? rows.filter((row) => Number(row.product_variant_id) === variantId)
        : byVariant.length
          ? byVariant
          : rows;
    const sum = (column: string) => used.reduce((total, row) => total + num(row[column]), 0);
    const totals: StockTotals = {
      product_id: productId,
      available: sum('quantity_available'),
      on_hand: sum('quantity_on_hand'),
      reserved: sum('quantity_reserved'),
    };
    return { record_id: null, fields: stockOutput(ctx.output, totals), data: totals };
  }
}
