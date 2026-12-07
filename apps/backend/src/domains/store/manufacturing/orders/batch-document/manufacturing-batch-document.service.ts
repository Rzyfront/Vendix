import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../../common/services/s3.service';
import {
  formatStoreDate,
  formatStoreTime,
  resolveStoreTimezone,
} from '../../../../../common/utils/store-timezone.util';
import { UserRole } from '../../../../auth/enums/user-role.enum';
import { ManufacturingOrdersService } from '../manufacturing-orders.service';
import {
  BatchDocumentData,
  ManufacturingBatchDocumentBuilder,
} from './manufacturing-batch-document.builder';

/**
 * QUI-1011 — permission that unlocks the money columns of the batch document.
 * It is the one that configures the plant's cost method, so it already marks
 * who governs manufacturing costs (owner/admin/manager/supervisor and plant
 * manager by default); planners and operators get the document without costs.
 */
export const BATCH_DOCUMENT_COST_PERMISSION = 'store:manufacturing:settings:update';

export interface BatchDocumentUser {
  roles?: string[];
  permissions?: Array<{ name: string; status?: string }>;
}

/** Whether the requesting user may see the costs of the batch document. */
export function canSeeBatchDocumentCosts(user: BatchDocumentUser | undefined | null): boolean {
  if (!user) return false;
  if (user.roles?.includes(UserRole.SUPER_ADMIN)) return true;
  return (user.permissions ?? []).some(
    (p) => p.name === BATCH_DOCUMENT_COST_PERMISSION && (p.status ?? 'active') === 'active',
  );
}

type Decimalish = { toString(): string } | number | string | null | undefined;

function num(value: Decimalish): number {
  if (value == null) return 0;
  const n = Number(value.toString());
  return Number.isFinite(n) ? n : 0;
}

function numOrNull(value: Decimalish): number | null {
  return value == null ? null : num(value);
}

@Injectable()
export class ManufacturingBatchDocumentService {
  private readonly logger = new Logger(ManufacturingBatchDocumentService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3_service: S3Service,
    private readonly ordersService: ManufacturingOrdersService,
  ) {}

  /**
   * Builds the batch record PDF of one manufacturing order, in any state.
   * The order is read through `findOne`, so the same 404 and plant-access
   * rules of the detail apply.
   */
  async generate(
    id: number,
    user: BatchDocumentUser | undefined | null,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const data = await this.buildData(id, canSeeBatchDocumentCosts(user));
    const buffer = await ManufacturingBatchDocumentBuilder.generate(data);
    return {
      buffer,
      filename: `documentacion-lote-${data.order_number}.pdf`,
    };
  }

  async buildData(id: number, show_costs: boolean): Promise<BatchDocumentData> {
    const order = await this.ordersService.findOne(id);

    const [store, product, variant, recipe, plant, batch, outputs, creator, tz] =
      await Promise.all([
        this.prisma.stores.findUnique({
          where: { id: order.store_id },
          select: {
            name: true,
            organizations: {
              select: {
                name: true,
                legal_name: true,
                tax_id: true,
                phone: true,
                email: true,
                logo_url: true,
                addresses: { take: 1 },
              },
            },
          },
        }),
        this.prisma.products.findFirst({
          where: { id: order.product_id },
          select: { name: true, sku: true, stock_unit: true },
        }),
        order.product_variant_id
          ? this.prisma.product_variants.findFirst({
              where: { id: order.product_variant_id },
              select: { name: true, sku: true },
            })
          : null,
        order.recipe_id
          ? this.prisma.recipes.findFirst({
              where: { id: order.recipe_id },
              select: { code: true, version: true, yield_unit: true },
            })
          : null,
        order.plant_id
          ? this.prisma.manufacturing_plants.findFirst({
              where: { id: order.plant_id },
              select: { name: true, input_location_id: true, output_location_id: true },
            })
          : null,
        order.batch_id
          ? this.prisma.inventory_batches.findFirst({
              where: { id: order.batch_id },
              select: { batch_number: true, manufacturing_date: true, expiration_date: true },
            })
          : null,
        this.prisma.production_order_outputs.findMany({
          where: { production_order_id: order.id },
          orderBy: { produced_at: 'asc' },
          select: { produced_at: true, produced_qty: true, actual_cost: true },
        }),
        order.created_by
          ? this.prisma.users.findFirst({
              where: { id: order.created_by },
              select: { first_name: true, last_name: true },
            })
          : null,
        resolveStoreTimezone(this.prisma, order.store_id),
      ]);

    const location_ids = [
      plant?.input_location_id,
      plant?.output_location_id ?? order.location_id,
    ].filter((v): v is number => typeof v === 'number');
    const uom_ids = order.lines
      .map((l) => l.uom_id)
      .filter((v): v is number => typeof v === 'number');
    const [locations, uoms] = await Promise.all([
      location_ids.length
        ? this.prisma.inventory_locations.findMany({
            where: { id: { in: location_ids } },
            select: { id: true, name: true },
          })
        : ([] as Array<{ id: number; name: string }>),
      uom_ids.length
        ? this.prisma.units_of_measure.findMany({
            where: { id: { in: uom_ids } },
            select: { id: true, code: true },
          })
        : ([] as Array<{ id: number; code: string }>),
    ]);
    const location_name = (lid: number | null | undefined) =>
      locations.find((l) => l.id === lid)?.name;
    const uom_code = (uid: number | null | undefined) => uoms.find((u) => u.id === uid)?.code;

    const date = (d: Date | null | undefined) => (d ? formatStoreDate(d, tz) : undefined);
    const dateTime = (d: Date | null | undefined) =>
      d ? `${formatStoreDate(d, tz)} ${formatStoreTime(d, tz)}` : undefined;

    const org = store?.organizations;
    const logo = await this.downloadLogo(org?.logo_url);

    const product_name = variant?.name
      ? `${product?.name ?? order.product.name} · ${variant.name}`
      : (product?.name ?? order.product.name);

    const formula_label = recipe
      ? `${recipe.code || product_name} · versión ${recipe.version}`
      : undefined;

    const notes = order.notes?.trim();

    return {
      company_name: org?.legal_name || org?.name || 'N/A',
      company_nit: org?.tax_id || 'N/A',
      company_address: this.formatAddress(org?.addresses?.[0]),
      company_phone: org?.phone || undefined,
      company_email: org?.email || undefined,
      company_logo_buffer: logo,
      store_name: store?.name || undefined,
      plant_name: plant?.name || order.plant?.name || undefined,
      input_location_name: location_name(plant?.input_location_id),
      output_location_name: location_name(plant?.output_location_id ?? order.location_id),

      order_number: order.order_number ?? `OP-${order.id}`,
      status: order.status,
      batch_number: batch?.batch_number || undefined,
      manufacturing_date: date(batch?.manufacturing_date),
      expiration_date: date(batch?.expiration_date),

      created_at: dateTime(order.created_at),
      started_at: dateTime(order.started_at),
      produced_at: dateTime(order.produced_at),
      due_date: date(order.due_date),

      product_name,
      product_sku: variant?.sku || product?.sku || null,
      product_unit: product?.stock_unit || recipe?.yield_unit || null,
      planned_qty: num(order.planned_qty),
      produced_qty: num(order.produced_qty),

      formula_label,

      lines: order.lines.map((line) => ({
        name: line.component_product?.name ?? `Insumo #${line.component_product_id}`,
        sku: line.component_product?.sku ?? null,
        unit: uom_code(line.uom_id) ?? line.component_product?.stock_unit ?? null,
        planned_qty: num(line.planned_qty),
        consumed_qty: num(line.consumed_qty),
        // Input lots are not recorded by production yet (QUI-1011 phase 2).
        lot: null,
        unit_cost: show_costs ? numOrNull(line.unit_cost) : null,
        total_cost: show_costs ? numOrNull(line.total_cost) : null,
      })),
      outputs: outputs.map((o) => ({
        produced_at: dateTime(o.produced_at) ?? '—',
        produced_qty: num(o.produced_qty),
        actual_cost: show_costs ? numOrNull(o.actual_cost) : null,
      })),

      show_costs,
      planned_cost: show_costs ? numOrNull(order.planned_cost) : null,
      actual_cost: show_costs ? numOrNull(order.actual_cost) : null,
      unit_cost: show_costs ? numOrNull(order.unit_cost) : null,

      created_by_name: creator
        ? `${creator.first_name} ${creator.last_name}`.trim()
        : undefined,
      notes: notes || undefined,
      generated_at: dateTime(new Date()) ?? '',
    };
  }

  /** Best-effort: a logo that cannot be downloaded never blocks the document. */
  private async downloadLogo(url: string | null | undefined): Promise<Buffer | undefined> {
    if (!url) return undefined;
    try {
      return await this.s3_service.downloadImage(url);
    } catch {
      this.logger.warn('Could not download organization logo for batch document');
      return undefined;
    }
  }

  private formatAddress(
    address:
      | {
          address_line1?: string | null;
          address_line2?: string | null;
          city?: string | null;
          state_province?: string | null;
        }
      | null
      | undefined,
  ): string | undefined {
    if (!address) return undefined;
    const parts = [
      address.address_line1,
      address.address_line2,
      address.city,
      address.state_province,
    ].filter((p): p is string => !!p && p.trim().length > 0);
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
}
