import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ProductsBulkService } from '../../products/products-bulk.service';
import { assertVariantsAllowed } from '../../products/services/tiers-variants-exclusive.util';
import {
  CELL_NULL_MARKER,
  isNullCellText,
  parseBooleanCell,
  parseProductTypeCell,
  unknownProductTypeMessage,
} from '../../products/services/product-type-cell.util';
import {
  INITIAL_QUANTITY_NOT_FOR_PREPARED,
  loadKitchenContext,
  parseKdsDeliveryCell,
  resolveKitchenFields,
  type KitchenRow,
} from '../../products/services/product-kitchen-fields.util';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import {
  BulkImportApplyOptions,
  BulkImportApplyRowResult,
  BulkImportDryRunContext,
  BulkImportEntityHandler,
  BulkImportHandlerDryRunOutput,
  BulkImportRowIssue,
  BulkImportSessionRecord,
  BulkPreparedRow,
  BulkProductVariantsSummary,
} from '../bulk-import.types';
import { failedApplyResults } from '../services/bulk-import-apply-failure';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';

interface ParsedVariantItem {
  row_number: number;
  sku: string;
  name: string;
  attributes: Record<string, string>;
  price_override?: number;
  cost_price?: number;
  stock_quantity?: number;
  barcode?: string;
  is_on_sale?: boolean;
  sale_price?: number;
}

interface ParsedProductNode {
  row_number: number;
  name: string;
  sku: string;
  base_price: number;
  cost_price?: number;
  stock_quantity?: number;
  barcode?: string;
  brand_name?: string;
  category_names?: string[];
  description?: string;
  product_type?: string;
  kitchen_station?: string;
  /** QUI-1278 — texto de la celda «Entrega por KDS». */
  kds_delivery?: string;
  track_inventory?: boolean;
  is_on_sale?: boolean;
  sale_price?: number;
  tax_category_names?: string[];
  weight?: number;
  variants: ParsedVariantItem[];
  source_rows: number[];
  issues: BulkImportRowIssue[];
  is_orphan_variant?: boolean;
  orphan_parent_sku?: string;
  /** Parent already in the store: the file only adds variants to it. */
  store_parent_id?: number;
}

interface StoreProductRef {
  id: number;
  sku: string;
  name: string;
  base_price: number;
  has_multiple_price_tiers: boolean;
  product_type: string | null;
  kds_id: number | null;
}

const DIRECT_VARIANT_AXES: Array<{ field: string; label: string }> = [
  { field: 'variant_size', label: 'Talla' },
  { field: 'variant_color', label: 'Color' },
  { field: 'variant_diameter', label: 'Diámetro' },
  { field: 'variant_material', label: 'Material' },
];

/**
 * Only `;` and `|` separate several values in one cell: commas and slashes
 * belong to real values ("37,5", "1/2", "Algodón/Poliéster").
 */
const MULTI_VALUE_SPLIT_RE = /\s*[;|]\s*/;
/** A cell like "1/2", "37,5" or "10.5" is one measure, never a list. */
const SINGLE_NUMERIC_CELL_RE = /^\d+([/,.]\d+)?$/;

/**
 * Products bulk import handler (F1 + F4 + F7).
 *
 * - Reuses `ProductsBulkService.uploadProducts` so parent->variant trees, stock,
 *   categories, brands, taxes and barcode checks run through the single source of truth.
 * - Handles disorderly files (e.g. NOMBRE / CODIGO / PRECIO DE VENTA / CANTIDAD) with
 *   duplicate SKUs (`uniqueness_rule: 'suffix'` resolves collision-free suffixes).
 * - F7: Preserves parent + variant hierarchy across 3 input patterns:
 *     1) Explicit `parent_sku` (`SKU Padre`) rows linked to a parent row in the file
 *     2) Contiguous variant rows (`row_type='variant'` or blank name + attributes)
 *     3) Column-list expansion (`Talla: S, M, L` x `Color: Rojo, Azul`) OR
 *        repeated-name rows with distinct variant combinations
 *   Reports orphan variants without ever inventing a parent, and enforces
 *   `assertVariantsAllowed` exclusivity against price tiers.
 */
@Injectable()
export class ProductsBulkImportHandler implements BulkImportEntityHandler {
  readonly entity = 'products' as const;
  readonly defaultUploadType = 'products' as const;
  readonly defaultApplyEndpoint = 'store/bulk-import/products/apply';
  readonly requiredPermission = 'store:products:create';

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly productsBulk: ProductsBulkService,
    private readonly mapper: BulkColumnMapperService,
  ) {}

  async dryRun(
    ctx: BulkImportDryRunContext,
  ): Promise<BulkImportHandlerDryRunOutput> {
    const allIssues: BulkImportRowIssue[] = [];
    const pendingDecisions: string[] = [];

    // Fetch existing store SKUs and tier flags once for the entire batch
    const [existingProducts, existingVariants] = await Promise.all([
      this.prisma.products.findMany({
        where: { state: { not: 'archived' } },
        select: {
          id: true,
          sku: true,
          name: true,
          base_price: true,
          has_multiple_price_tiers: true,
          product_type: true,
          kds_id: true,
        },
      }),
      this.prisma.product_variants.findMany({
        where: { products: { state: { not: 'archived' } } },
        select: { id: true, sku: true, product_id: true },
      }),
    ]);

    const existingProductBySku = new Map<string, StoreProductRef>();
    const existingSkuSet = new Set<string>();
    for (const p of existingProducts) {
      if (p.sku) {
        const key = p.sku.trim().toLowerCase();
        existingProductBySku.set(key, {
          id: p.id,
          sku: p.sku,
          name: p.name,
          base_price: Number(p.base_price ?? 0),
          has_multiple_price_tiers: Boolean(p.has_multiple_price_tiers),
          product_type: p.product_type ?? null,
          kds_id: p.kds_id ?? null,
        });
        existingSkuSet.add(key);
      }
    }
    for (const v of existingVariants) {
      if (v.sku) existingSkuSet.add(v.sku.trim().toLowerCase());
    }

    // Check missing required columns early
    if (ctx.missing_required.length > 0 && ctx.raw_rows.length > 0) {
      const missingDesc = ctx.missing_required
        .map((g) => g.join(' o '))
        .join(', ');
      allIssues.push({
        row: 1,
        code: 'MISSING_REQUIRED_COLUMNS',
        severity: 'error',
        message: `Faltan columnas obligatorias sin mapear: ${missingDesc}. No se inventan columnas faltantes.`,
      });
    }

    // Step 1: Parse & group rows (handling F7 variants: parent_sku, contiguous, column-expansion, or combo-rows)
    const {
      nodes,
      expandedFromColumns,
      attributeAxes,
      orphanVariants,
    } = this.buildProductTree(ctx, existingProductBySku);

    // Step 2: Resolve duplicate parent SKUs (e.g. ORIA.xlsx code 20008 in 9 rows)
    const skuItems = nodes
      .filter((n) => !n.is_orphan_variant && !n.store_parent_id && n.sku)
      .map((n) => ({ row_number: n.row_number, value: n.sku }));

    const dupResolution = this.mapper.resolveDuplicates(
      skuItems,
      'sku',
      ctx.input.uniqueness_rule,
      ctx.input.mode === 'create' ? existingSkuSet : new Set(),
    );

    if (
      dupResolution.groups.length > 0 &&
      ctx.input.uniqueness_rule === 'reject'
    ) {
      const sample = dupResolution.groups
        .slice(0, 3)
        .map((g) => `"${g.value}" (${g.rows.length} filas)`)
        .join(', ');
      pendingDecisions.push(
        `Se detectaron códigos/SKU repetidos en el archivo: ${sample}. Confirma si deseas aplicar sufijos correlativos (uniqueness_rule="suffix", ej. ${dupResolution.groups[0].proposed_values.slice(0, 3).map((p) => p.resolved).join(', ')}) o omitir duplicados (uniqueness_rule="skip").`,
      );
    }

    // Step 3: Validate each node & enforce variant SKU uniqueness + assertVariantsAllowed
    const preparedRows: BulkPreparedRow[] = [];
    const tierConflictRows: number[] = [];
    const parentStockIgnoredRows: number[] = [];
    const preparedRowNumbers = new Set<number>();
    const kitchenContext = await loadKitchenContext(
      this.prisma,
      nodes.map((n) => this.kitchenRowOf(n)),
      ctx.store_id,
    );
    const stockedVariantsByRow = new Map<number, ParsedVariantItem[]>();
    const occupiedVariantSkus = new Set<string>(existingSkuSet);
    let totalVariantsCount = 0;

    for (const node of nodes) {
      const rowIssues: BulkImportRowIssue[] = [...node.issues];

      // Apply SKU duplicate resolution
      if (dupResolution.resolvedByRow.has(node.row_number)) {
        const resolvedSku = dupResolution.resolvedByRow.get(node.row_number)!;
        rowIssues.push({
          row: node.row_number,
          field: 'sku',
          code: 'SKU_SUFFIX_APPLIED',
          severity: 'warning',
          message: `SKU repetido "${node.sku}" renombrado a "${resolvedSku}" según regla de sufijos.`,
        });
        node.sku = resolvedSku;
      } else if (dupResolution.skippedRows.has(node.row_number)) {
        rowIssues.push({
          row: node.row_number,
          field: 'sku',
          code: 'DUPLICATE_SKU_SKIPPED',
          severity: 'warning',
          message: `SKU duplicado "${node.sku}" omitido según política.`,
        });
        allIssues.push(...rowIssues);
        preparedRows.push({
          row_number: node.row_number,
          data: this.toBulkProductPayload(node),
          action: 'skip',
          issues: rowIssues,
        });
        continue;
      } else if (dupResolution.rejectedRows.has(node.row_number)) {
        rowIssues.push({
          row: node.row_number,
          field: 'sku',
          code: 'DUPLICATE_SKU',
          severity: 'error',
          message: `SKU duplicado "${node.sku}" dentro del archivo. Define uniqueness_rule="suffix" o "skip".`,
        });
      }

      // Handle orphan variants (F7)
      if (node.is_orphan_variant) {
        if (ctx.input.orphan_variant_policy === 'discard') {
          rowIssues.push({
            row: node.row_number,
            field: 'parent_sku',
            code: 'ORPHAN_VARIANT_DISCARDED',
            severity: 'warning',
            message: `Variante huérfana (SKU Padre "${node.orphan_parent_sku}") descartada por política.`,
          });
          allIssues.push(...rowIssues);
          preparedRows.push({
            row_number: node.row_number,
            data: this.toBulkProductPayload(node),
            action: 'skip',
            issues: rowIssues,
          });
          continue;
        }
        if (ctx.input.orphan_variant_policy === 'ask') {
          rowIssues.push({
            row: node.row_number,
            field: 'parent_sku',
            code: 'ORPHAN_VARIANT',
            severity: 'error',
            message: `El SKU Padre "${node.orphan_parent_sku}" no existe en el archivo. Indica si deseas crear esta fila como producto independiente o descartarla; nunca se inventa el padre.`,
          });
        } else if (ctx.input.orphan_variant_policy === 'create_standalone') {
          rowIssues.push({
            row: node.row_number,
            field: 'parent_sku',
            code: 'ORPHAN_VARIANT_STANDALONE',
            severity: 'warning',
            message: `Variante huérfana (SKU Padre "${node.orphan_parent_sku}") promovida a producto independiente por confirmación.`,
          });
        }
      }

      // Misma regla de «Tipo» que aplica la carga (QUI-1274).
      if (parseProductTypeCell(node.product_type) === null) {
        rowIssues.push({
          row: node.row_number,
          field: 'product_type',
          code: 'UNKNOWN_PRODUCT_TYPE',
          severity: 'error',
          message: unknownProductTypeMessage(node.product_type),
        });
      }

      // Basic required validations
      if (!node.name || node.name.trim().length === 0) {
        rowIssues.push({
          row: node.row_number,
          field: 'name',
          code: 'NAME_REQUIRED',
          severity: 'error',
          message: 'Falta el nombre del producto.',
        });
      }
      if (!Number.isFinite(node.base_price) || node.base_price < 0) {
        rowIssues.push({
          row: node.row_number,
          field: 'base_price',
          code: 'INVALID_PRICE',
          severity: 'error',
          message: 'El precio de venta es obligatorio y debe ser un número mayor o igual a 0.',
        });
      }
      if (node.cost_price !== undefined && node.cost_price < 0) {
        rowIssues.push({
          row: node.row_number,
          field: 'cost_price',
          code: 'INVALID_COST',
          severity: 'error',
          message: 'El costo no puede ser negativo.',
        });
      }
      if (node.stock_quantity !== undefined && node.stock_quantity < 0) {
        rowIssues.push({
          row: node.row_number,
          field: 'stock_quantity',
          code: 'INVALID_STOCK',
          severity: 'error',
          message: 'La cantidad en inventario no puede ser negativa.',
        });
      }

      // Existing SKU collision check + F7 assertVariantsAllowed check
      const existing = node.sku
        ? existingProductBySku.get(node.sku.toLowerCase())
        : undefined;

      let action: BulkPreparedRow['action'] = 'create';
      let existingId: number | undefined;
      // Producto cuyo tipo y estación conserva la fila; null si crea uno nuevo.
      let typeOwner = existing ?? null;

      if (node.store_parent_id) {
        // The rows point at a parent that already exists in the store: only
        // its variants are added; name and price are sent back unchanged.
        action = 'update';
        existingId = node.store_parent_id;
        rowIssues.push({
          row: node.row_number,
          field: 'parent_sku',
          code: 'VARIANT_PARENT_IN_STORE',
          severity: 'warning',
          message: `El SKU Padre "${node.sku}" no está en el archivo pero ya existe en la tienda ("${node.name}"): las variantes de las filas ${node.source_rows.join(', ')} se agregan a ese producto.`,
        });
      } else if (existing) {
        if (
          ctx.input.mode === 'create' &&
          ctx.input.uniqueness_rule === 'reject'
        ) {
          rowIssues.push({
            row: node.row_number,
            field: 'sku',
            code: 'SKU_ALREADY_EXISTS',
            severity: 'error',
            message: `Ya existe un producto con el SKU "${node.sku}" en la tienda ("${existing.name}"). Usa mode="upsert" o uniqueness_rule="suffix"/"skip".`,
          });
        } else if (
          ctx.input.mode === 'create' &&
          ctx.input.uniqueness_rule === 'skip'
        ) {
          action = 'skip';
          rowIssues.push({
            row: node.row_number,
            field: 'sku',
            code: 'SKU_EXISTS_SKIPPED',
            severity: 'warning',
            message: `SKU "${node.sku}" ya existe en la tienda; fila omitida.`,
          });
        } else if (
          ctx.input.mode === 'create' &&
          ctx.input.uniqueness_rule === 'suffix'
        ) {
          const uniqueSku = this.nextUniqueSku(node.sku, occupiedVariantSkus);
          rowIssues.push({
            row: node.row_number,
            field: 'sku',
            code: 'SKU_DB_SUFFIX_APPLIED',
            severity: 'warning',
            message: `SKU "${node.sku}" ya existía en la tienda; ajustado a "${uniqueSku}".`,
          });
          node.sku = uniqueSku;
          typeOwner = null;
          occupiedVariantSkus.add(uniqueSku.toLowerCase());
        } else {
          action = 'update';
          existingId = existing.id;
        }
      } else if (ctx.input.mode === 'update') {
        rowIssues.push({
          row: node.row_number,
          field: 'sku',
          code: 'SKU_NOT_FOUND_FOR_UPDATE',
          severity: 'error',
          message: `No existe un producto con SKU "${node.sku}" para actualizar.`,
        });
      }

      // Tipo, estación y control de inventario: la misma regla de la carga.
      const kitchen = resolveKitchenFields(
        this.kitchenRowOf(node),
        typeOwner,
        kitchenContext,
      );
      if (kitchen.type === 'prepared') preparedRowNumbers.add(node.row_number);
      if (action !== 'skip') {
        const warnings = [...kitchen.warnings];
        if (kitchen.typeChange && action === 'update') {
          warnings.push(kitchen.typeChange.warning);
        }
        if (
          kitchen.type === 'prepared' &&
          node.stock_quantity !== undefined &&
          node.variants.length === 0
        ) {
          warnings.push({
            code: 'INITIAL_QUANTITY_NOT_FOR_PREPARED',
            message: INITIAL_QUANTITY_NOT_FOR_PREPARED,
            field: 'stock_quantity',
          });
        }
        rowIssues.push(
          ...kitchen.errors.map((e) => ({
            ...e,
            row: node.row_number,
            severity: 'error' as const,
          })),
          ...warnings.map((w) => ({
            ...w,
            row: node.row_number,
            severity: 'warning' as const,
          })),
        );
      }

      // F7: Exclusivity check between variants and price tiers (`assertVariantsAllowed`)
      if (node.variants.length > 0) {
        if (existing) {
          try {
            await assertVariantsAllowed(this.prisma as any, existing.id, {
              action: 'bulk_import_variants',
            });
          } catch (err: any) {
            tierConflictRows.push(node.row_number);
            rowIssues.push({
              row: node.row_number,
              field: 'variants',
              code: 'PRODUCT_TIERS_VARIANTS_EXCLUSIVE',
              severity: 'error',
              message:
                err?.response?.message ??
                err?.message ??
                'Multi-tarifa y variantes son excluyentes: este producto tiene tarifas por cantidad activas.',
            });
          }
        }

        // Ensure every variant has a valid non-colliding SKU & valid price/stock
        const localVarSkus = new Set<string>();
        for (const variant of node.variants) {
          let vSku = variant.sku?.trim();
          if (!vSku) {
            const attrSuffix = Object.values(variant.attributes)
              .map((v) => headerKey(v).replace(/\s+/g, '-').toUpperCase())
              .filter(Boolean)
              .join('-');
            const base = node.sku || `VAR-${node.row_number}`;
            vSku = attrSuffix ? `${base}-${attrSuffix}` : `${base}-V`;
          }
          if (
            localVarSkus.has(vSku.toLowerCase()) ||
            (ctx.input.mode === 'create' &&
              occupiedVariantSkus.has(vSku.toLowerCase()))
          ) {
            if (ctx.input.uniqueness_rule === 'suffix') {
              const resolved = this.nextUniqueSku(
                vSku,
                new Set([...localVarSkus, ...occupiedVariantSkus]),
              );
              rowIssues.push({
                row: variant.row_number,
                field: 'sku',
                code: 'VARIANT_SKU_SUFFIX_APPLIED',
                severity: 'warning',
                message: `SKU de variante "${vSku}" renombrado a "${resolved}".`,
              });
              vSku = resolved;
            } else if (localVarSkus.has(vSku.toLowerCase())) {
              rowIssues.push({
                row: variant.row_number,
                field: 'sku',
                code: 'DUPLICATE_VARIANT_SKU',
                severity: 'error',
                message: `SKU de variante duplicado "${vSku}" dentro del producto "${node.name}".`,
              });
            }
          }
          variant.sku = vSku;
          localVarSkus.add(vSku.toLowerCase());
          occupiedVariantSkus.add(vSku.toLowerCase());

          if (
            variant.price_override !== undefined &&
            variant.price_override <= 0
          ) {
            rowIssues.push({
              row: variant.row_number,
              field: 'price_override',
              code: 'INVALID_VARIANT_PRICE',
              severity: 'error',
              message: `El precio de la variante "${variant.name}" debe ser mayor que 0.`,
            });
          }
          if (
            variant.stock_quantity !== undefined &&
            variant.stock_quantity < 0
          ) {
            rowIssues.push({
              row: variant.row_number,
              field: 'stock_quantity',
              code: 'INVALID_VARIANT_STOCK',
              severity: 'error',
              message: `El stock de la variante "${variant.name}" no puede ser negativo.`,
            });
          }
        }
        totalVariantsCount += node.variants.length;

        // Stock lives on each variant: the parent's own quantity is never
        // spread across them, it is ignored and said so.
        if (node.stock_quantity !== undefined && node.stock_quantity > 0) {
          parentStockIgnoredRows.push(node.row_number);
          rowIssues.push({
            row: node.row_number,
            field: 'stock_quantity',
            code: 'PARENT_STOCK_IGNORED_WITH_VARIANTS',
            severity: 'warning',
            message: `Se ignoró la cantidad del producto "${node.name}" (${node.stock_quantity}): tiene variantes y el stock se carga por variante, no se reparte desde el padre.`,
          });
        }

        const stockedVariants = node.variants.filter(
          (v) => v.stock_quantity !== undefined && v.stock_quantity > 0,
        );
        const untracked =
          node.track_inventory === false ||
          kitchen.type === 'service' ||
          kitchen.type === 'prepared';
        if (stockedVariants.length > 0 && untracked) {
          rowIssues.push({
            row: node.row_number,
            field: 'stock_quantity',
            code: 'VARIANT_STOCK_NOT_TRACKED',
            severity: 'warning',
            message: `Las variantes de "${node.name}" traen stock, pero el producto es un servicio, un plato preparado o no controla inventario: no se cargará.`,
          });
        } else if (stockedVariants.length > 0) {
          stockedVariantsByRow.set(node.row_number, stockedVariants);
        }
      }

      if (node.sku) occupiedVariantSkus.add(node.sku.toLowerCase());

      const hasErrors = rowIssues.some((i) => i.severity === 'error');
      if (hasErrors) action = 'error';

      allIssues.push(...rowIssues);
      preparedRows.push({
        row_number: node.row_number,
        data: this.toBulkProductPayload(node),
        action,
        existing_id: existingId,
        issues: rowIssues,
      });
    }

    let orphanDecision: string | undefined;
    if (
      orphanVariants.length > 0 &&
      ctx.input.orphan_variant_policy === 'ask'
    ) {
      orphanDecision = `Se encontraron ${orphanVariants.length} fila(s) de variante sin producto padre en el archivo (filas ${orphanVariants.map((o) => o.row).slice(0, 5).join(', ')}). Pregunta a la persona si desea crearlas como productos independientes (orphan_variant_policy="create_standalone") o descartarlas (orphan_variant_policy="discard"). Nunca inventes el padre.`;
      pendingDecisions.push(orphanDecision);
    }

    // Variant stock that the apply would load (rows that are not skipped
    // or in error): it is an initial load, so it needs the ack too.
    let variantsWithStock = 0;
    let variantStockUnits = 0;
    for (const row of preparedRows) {
      if (row.action === 'skip' || row.action === 'error') continue;
      for (const v of stockedVariantsByRow.get(row.row_number) ?? []) {
        variantsWithStock++;
        variantStockUnits += v.stock_quantity ?? 0;
      }
    }

    const variantsSummary: BulkProductVariantsSummary | undefined =
      totalVariantsCount > 0 ||
      orphanVariants.length > 0 ||
      tierConflictRows.length > 0
        ? {
            parent_count: nodes.filter((n) => n.variants.length > 0).length,
            variant_count: totalVariantsCount,
            expanded_from_columns: expandedFromColumns,
            attribute_axes: Array.from(attributeAxes),
            orphan_variants: orphanVariants,
            tier_conflict_rows: tierConflictRows,
            orphan_policy: ctx.input.orphan_variant_policy,
            variants_with_stock: variantsWithStock,
            variant_stock_units: variantStockUnits,
            parent_stock_ignored_rows: parentStockIgnoredRows,
          }
        : undefined;

    return {
      rows: preparedRows,
      issues: allIssues,
      duplicates: dupResolution.groups,
      variants_summary: variantsSummary,
      // Product stock and variant stock are both an initial load: either one
      // asks for confirmation before applying.
      initial_load_requires_ack:
        variantsWithStock > 0 ||
        preparedRows.some(
          (row) =>
            row.action !== 'skip' &&
            !preparedRowNumbers.has(row.row_number) &&
            Number(row.data.stock_quantity ?? 0) > 0,
        ),
      pending_decisions: pendingDecisions,
      orphan_decision: orphanDecision,
    };
  }

  async applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<BulkImportApplyRowResult[]> {
    const CHUNK_SIZE = 100;
    const out: BulkImportApplyRowResult[] = [];
    const user = options.user ?? {
      id: session.user_id,
      store_id: session.store_id,
      organization_id: session.organization_id,
    };

    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      const chunk = rows.slice(i, i + CHUNK_SIZE);
      const productsPayload = chunk.map((r) => ({
        ...(r.data as Record<string, any>),
      }));

      const uploadRes = await this.productsBulk
        .uploadProducts({ products: productsPayload as any }, user, {
          rowOffset: options.offset + i,
          initialLoad: options.initial_load_ack === true,
          allowVariantStock: true,
        })
        .catch((err: unknown) => {
          out.push(...failedApplyResults(chunk, err, 'APPLY_BATCH_FAILED'));
          return null;
        });
      if (!uploadRes) continue;

      for (let j = 0; j < chunk.length; j++) {
        const prepared = chunk[j];
        const itemRes = uploadRes.results[j];
        if (!itemRes) {
          out.push({
            row: prepared.row_number,
            status: 'failed',
            code: 'NO_RESULT',
            message: 'Sin respuesta del servicio de productos para esta fila.',
          });
          continue;
        }
        if (itemRes.status === 'success') {
          out.push({
            row: prepared.row_number,
            status:
              itemRes.action === 'update' ||
              prepared.action === 'update'
                ? 'updated'
                : 'created',
            id: itemRes.product?.id,
            label:
              itemRes.product?.name ??
              String((prepared.data as any)?.name ?? ''),
            message: itemRes.message,
            ...(itemRes.variant_stock
              ? { variant_stock: itemRes.variant_stock }
              : {}),
          });
        } else if (itemRes.status === 'skipped') {
          out.push({
            row: prepared.row_number,
            status: 'skipped',
            label: String((prepared.data as any)?.name ?? ''),
            message: itemRes.message,
          });
        } else {
          out.push({
            row: prepared.row_number,
            status: 'failed',
            label: String((prepared.data as any)?.name ?? ''),
            message: itemRes.message || 'Error al guardar el producto.',
          });
        }
      }
    }

    return out;
  }

  /**
   * Builds the parent->variants product tree (F7):
   * - Explicit `parent_sku` links variants to their parent row (before or after).
   * - Missing `parent_sku` parent -> flagged as orphan variant (never invented!).
   * - Multi-value attribute columns (`Talla: S, M, L`) expand into child variants.
   * - Repeated product names with distinct attribute columns (`Talla`/`Color`)
   *   group under ONE parent product with all combinations as child variants.
   */
  private buildProductTree(
    ctx: BulkImportDryRunContext,
    storeProductBySku: ReadonlyMap<string, StoreProductRef>,
  ): {
    nodes: ParsedProductNode[];
    expandedFromColumns: boolean;
    attributeAxes: Set<string>;
    orphanVariants: BulkProductVariantsSummary['orphan_variants'];
  } {
    const attributeAxes = new Set<string>();
    const orphanVariants: BulkProductVariantsSummary['orphan_variants'] = [];
    let expandedFromColumns = false;

    const hasExplicitParentCol = ctx.raw_rows.some(
      (r) => !!r.mapped['parent_sku'],
    );
    const hasRowTypeCol = ctx.raw_rows.some((r) => !!r.mapped['row_type']);

    // Pass 1: index explicit parent rows by SKU when parent_sku is used
    const parentBySku = new Map<string, ParsedProductNode>();
    const nodes: ParsedProductNode[] = [];
    const groupedByName = new Map<string, ParsedProductNode>();
    let lastParent: ParsedProductNode | null = null;

    if (hasExplicitParentCol) {
      // Pre-create parent nodes so child rows can appear before OR after parent
      for (const row of ctx.raw_rows) {
        if (row.mapped['parent_sku']) continue;
        const node = this.parseBaseProductNode(row.row_number, row.mapped);
        nodes.push(node);
        if (node.sku && !parentBySku.has(node.sku.toLowerCase())) {
          parentBySku.set(node.sku.toLowerCase(), node);
        }
      }

      for (const row of ctx.raw_rows) {
        const parentSku = row.mapped['parent_sku']?.trim();
        if (!parentSku) continue;
        const attrs = this.extractRowAttributes(row.mapped, attributeAxes);
        let parent = parentBySku.get(parentSku.toLowerCase());
        const storeParent = storeProductBySku.get(parentSku.toLowerCase());
        if (!parent && storeParent) {
          parent = {
            row_number: row.row_number,
            name: storeParent.name,
            sku: storeParent.sku,
            base_price: storeParent.base_price,
            variants: [],
            source_rows: [],
            issues: [],
            store_parent_id: storeParent.id,
          };
          parentBySku.set(parentSku.toLowerCase(), parent);
          nodes.push(parent);
        }
        if (!parent) {
          orphanVariants.push({
            row: row.row_number,
            parent_sku: parentSku,
            sku: row.mapped['sku']?.trim() || undefined,
            name: row.mapped['name']?.trim() || undefined,
            attributes: Object.keys(attrs).length > 0 ? attrs : undefined,
          });
          const orphanNode = this.parseBaseProductNode(
            row.row_number,
            row.mapped,
          );
          orphanNode.is_orphan_variant = true;
          orphanNode.orphan_parent_sku = parentSku;
          nodes.push(orphanNode);
          continue;
        }
        parent.variants.push(
          this.buildVariantItem(row.row_number, row.mapped, parent, attrs),
        );
        parent.source_rows.push(row.row_number);
      }

      // Sort by original row_number for deterministic reporting
      nodes.sort((a, b) => a.row_number - b.row_number);
      return { nodes, expandedFromColumns, attributeAxes, orphanVariants };
    }

    // No explicit parent_sku column: inspect rows for contiguous variants,
    // multi-value expansion (Talla="S; M; L"), or repeated-name combination rows.
    const nameCounts = new Map<string, number>();
    for (const row of ctx.raw_rows) {
      const key = headerKey((row.mapped['name'] ?? '').trim());
      if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }

    for (const row of ctx.raw_rows) {
      const m = row.mapped;
      const rowTypeNorm = m['row_type'] ? headerKey(m['row_type']) : '';
      const isMarkedVariant =
        hasRowTypeCol &&
        ['variante', 'variant', 'hija', 'subproducto', 'si', 'true'].includes(
          rowTypeNorm,
        );

      const multiAxisValues = this.extractMultiValueAttributes(
        m,
        attributeAxes,
      );
      const singleAttrs = this.extractRowAttributes(m, attributeAxes);
      const hasAttrs = Object.keys(singleAttrs).length > 0;
      const name = (m['name'] ?? '').trim();

      // Pattern A: Marked variant row or blank-name row with attributes following a parent
      if (isMarkedVariant || (!name && hasAttrs)) {
        if (!lastParent) {
          orphanVariants.push({
            row: row.row_number,
            parent_sku: '(sin padre previo)',
            sku: m['sku']?.trim() || undefined,
            name: name || undefined,
            attributes: hasAttrs ? singleAttrs : undefined,
          });
          const orphanNode = this.parseBaseProductNode(row.row_number, m);
          orphanNode.is_orphan_variant = true;
          orphanNode.orphan_parent_sku = '(sin padre previo)';
          nodes.push(orphanNode);
          continue;
        }
        lastParent.variants.push(
          this.buildVariantItem(row.row_number, m, lastParent, singleAttrs),
        );
        lastParent.source_rows.push(row.row_number);
        continue;
      }

      // Pattern B: Column-list expansion (e.g. Talla="S, M, L" x Color="Rojo, Azul")
      if (multiAxisValues.some((axis) => axis.values.length > 1)) {
        expandedFromColumns = true;
        const parent = this.parseBaseProductNode(row.row_number, m);
        const combos = this.cartesianAttributes(multiAxisValues);
        for (const combo of combos) {
          const suffix = Object.values(combo)
            .map((v) => headerKey(v).replace(/\s+/g, '-').toUpperCase())
            .filter(Boolean)
            .join('-');
          const vSku = parent.sku ? `${parent.sku}-${suffix}` : '';
          parent.variants.push({
            row_number: row.row_number,
            sku: vSku,
            name: `${parent.name} ${Object.values(combo).join(' ')}`.trim(),
            attributes: combo,
            price_override:
              parent.base_price > 0 ? parent.base_price : undefined,
            cost_price: parent.cost_price,
          });
        }
        // The row's quantity is the parent's: it is never copied into each
        // combination (that would multiply it). The dry-run reports it as
        // ignored because the product has variants.
        nodes.push(parent);
        lastParent = parent;
        if (parent.name) {
          groupedByName.set(headerKey(parent.name), parent);
        }
        continue;
      }

      // Pattern C: one row per variant combination. Only a name repeated in
      // two or more rows groups them; a single row keeps its attribute as data.
      if (name && hasAttrs && (nameCounts.get(headerKey(name)) ?? 0) >= 2) {
        const nameKey = headerKey(name);
        const existingParent = groupedByName.get(nameKey);
        if (existingParent) {
          // Promote existing parent's own attributes into its first variant if needed
          existingParent.variants.push(
            this.buildVariantItem(
              row.row_number,
              m,
              existingParent,
              singleAttrs,
            ),
          );
          existingParent.source_rows.push(row.row_number);
          lastParent = existingParent;
          continue;
        }

        // First row of a product with variant attributes: create parent + first variant
        const parent = this.parseBaseProductNode(row.row_number, m);
        const firstVariant = this.buildVariantItem(
          row.row_number,
          m,
          parent,
          singleAttrs,
        );
        // Distinct variant SKU so it never collides with parent SKU
        if (
          firstVariant.sku &&
          parent.sku &&
          firstVariant.sku.toLowerCase() === parent.sku.toLowerCase()
        ) {
          const attrSuffix = Object.values(singleAttrs)
            .map((v) => headerKey(v).replace(/\s+/g, '-').toUpperCase())
            .filter(Boolean)
            .join('-');
          firstVariant.sku = attrSuffix
            ? `${parent.sku}-${attrSuffix}`
            : `${parent.sku}-V1`;
        }
        parent.variants.push(firstVariant);
        parent.stock_quantity = undefined;
        nodes.push(parent);
        groupedByName.set(nameKey, parent);
        lastParent = parent;
        continue;
      }

      // Standard simple product row
      const node = this.parseBaseProductNode(row.row_number, m);
      nodes.push(node);
      lastParent = node;
      if (node.name) {
        groupedByName.set(headerKey(node.name), node);
      }
    }

    return { nodes, expandedFromColumns, attributeAxes, orphanVariants };
  }

  private parseBaseProductNode(
    rowNumber: number,
    m: Record<string, string>,
  ): ParsedProductNode {
    const issues: BulkImportRowIssue[] = [];
    const name = (m['name'] ?? '').trim();
    const sku = (m['sku'] ?? '').trim();

    const parsedPrice = this.mapper.parseMoney(m['base_price']);
    const basePrice = parsedPrice ?? NaN;
    if (m['base_price'] && parsedPrice === null) {
      issues.push({
        row: rowNumber,
        field: 'base_price',
        code: 'INVALID_PRICE_FORMAT',
        severity: 'error',
        message: `No se pudo interpretar el precio "${m['base_price']}".`,
      });
    }

    let costPrice: number | undefined;
    if (m['cost_price']) {
      const parsed = this.mapper.parseMoney(m['cost_price']);
      if (parsed === null) {
        issues.push({
          row: rowNumber,
          field: 'cost_price',
          code: 'INVALID_COST_FORMAT',
          severity: 'error',
          message: `No se pudo interpretar el costo "${m['cost_price']}".`,
        });
      } else {
        costPrice = parsed;
      }
    }

    let stockQuantity: number | undefined;
    if (m['stock_quantity']) {
      const parsed = this.mapper.parseInteger(m['stock_quantity']);
      if (parsed === null) {
        issues.push({
          row: rowNumber,
          field: 'stock_quantity',
          code: 'INVALID_STOCK_FORMAT',
          severity: 'error',
          message: `La cantidad "${m['stock_quantity']}" debe ser un número entero.`,
        });
      } else {
        stockQuantity = parsed;
      }
    }

    const categories = m['category_names']
      ? m['category_names']
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const taxes = m['tax_category_names']
      ? m['tax_category_names']
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

    const trackInventory = m['track_inventory']
      ? (this.mapper.parseBoolean(m['track_inventory']) ??
        parseBooleanCell(m['track_inventory']) ??
        undefined)
      : undefined;

    const isOnSale = m['is_on_sale']
      ? (this.mapper.parseBoolean(m['is_on_sale']) ?? undefined)
      : undefined;

    const salePrice = m['sale_price']
      ? (this.mapper.parseMoney(m['sale_price']) ?? undefined)
      : undefined;

    const weight = m['weight']
      ? (this.mapper.parseMoney(m['weight']) ?? undefined)
      : undefined;

    // «-» y «NULL» como en la plantilla: sin tipo, y quitar la estación.
    const typeText = m['product_type']?.trim() ?? '';
    const stationText = m['kitchen_station']?.trim() ?? '';
    const kdsDeliveryText = m['kds_delivery']?.trim() ?? '';

    return {
      row_number: rowNumber,
      name,
      sku,
      base_price: basePrice,
      cost_price: costPrice,
      stock_quantity: stockQuantity,
      barcode: m['barcode']?.trim() || undefined,
      brand_name: m['brand_name']?.trim() || undefined,
      category_names: categories,
      description: m['description']?.trim() || undefined,
      product_type: isNullCellText(typeText) ? undefined : typeText || undefined,
      kitchen_station: isNullCellText(stationText)
        ? CELL_NULL_MARKER
        : stationText || undefined,
      kds_delivery: isNullCellText(kdsDeliveryText)
        ? CELL_NULL_MARKER
        : kdsDeliveryText || undefined,
      track_inventory: trackInventory,
      is_on_sale: isOnSale,
      sale_price: salePrice,
      tax_category_names: taxes,
      weight,
      variants: [],
      source_rows: [rowNumber],
      issues,
    };
  }

  private buildVariantItem(
    rowNumber: number,
    m: Record<string, string>,
    parent: ParsedProductNode,
    attributes: Record<string, string>,
  ): ParsedVariantItem {
    const attrLabel = Object.values(attributes).join(' ').trim();
    const rawName = (m['name'] ?? '').trim();
    const name =
      rawName && headerKey(rawName) !== headerKey(parent.name)
        ? rawName
        : `${parent.name} ${attrLabel}`.trim();

    const parsedPrice = this.mapper.parseMoney(m['base_price']);
    const priceOverride =
      parsedPrice !== null && parsedPrice > 0 ? parsedPrice : undefined;
    const costPrice = m['cost_price']
      ? (this.mapper.parseMoney(m['cost_price']) ?? undefined)
      : undefined;
    const stockQuantity = m['stock_quantity']
      ? (this.mapper.parseInteger(m['stock_quantity']) ?? undefined)
      : undefined;
    // A variant quantity that is not an integer is an error, not silently
    // "no stock" (the parent's own row already reports it when shared).
    if (
      m['stock_quantity'] &&
      stockQuantity === undefined &&
      !parent.issues.some(
        (i) => i.row === rowNumber && i.field === 'stock_quantity',
      )
    ) {
      parent.issues.push({
        row: rowNumber,
        field: 'stock_quantity',
        code: 'INVALID_STOCK_FORMAT',
        severity: 'error',
        message: `La cantidad "${m['stock_quantity']}" de la variante debe ser un número entero.`,
      });
    }

    const rawSku = (m['sku'] ?? '').trim();
    let sku = rawSku;
    if (
      sku &&
      parent.sku &&
      sku.toLowerCase() === parent.sku.toLowerCase() &&
      attrLabel
    ) {
      const suffix = Object.values(attributes)
        .map((v) => headerKey(v).replace(/\s+/g, '-').toUpperCase())
        .filter(Boolean)
        .join('-');
      sku = `${parent.sku}-${suffix}`;
    }

    return {
      row_number: rowNumber,
      sku,
      name,
      attributes,
      price_override: priceOverride,
      cost_price: costPrice,
      stock_quantity: stockQuantity,
      barcode: m['barcode']?.trim() || undefined,
      is_on_sale: m['is_on_sale']
        ? (this.mapper.parseBoolean(m['is_on_sale']) ?? undefined)
        : undefined,
      sale_price: m['sale_price']
        ? (this.mapper.parseMoney(m['sale_price']) ?? undefined)
        : undefined,
    };
  }

  private extractRowAttributes(
    m: Record<string, string>,
    axesSink: Set<string>,
  ): Record<string, string> {
    const attrs: Record<string, string> = {};
    for (const axis of DIRECT_VARIANT_AXES) {
      const val = m[axis.field]?.trim();
      if (val) {
        attrs[axis.label] = val;
        axesSink.add(axis.label);
      }
    }
    for (const n of [1, 2, 3] as const) {
      const k = m[`attr_name_${n}`]?.trim();
      const v = m[`attr_value_${n}`]?.trim();
      if (k && v) {
        attrs[k] = v;
        axesSink.add(k);
      }
    }
    return attrs;
  }

  private extractMultiValueAttributes(
    m: Record<string, string>,
    axesSink: Set<string>,
  ): Array<{ axis: string; values: string[] }> {
    const axes: Array<{ axis: string; values: string[] }> = [];
    for (const axis of DIRECT_VARIANT_AXES) {
      const raw = m[axis.field]?.trim();
      if (!raw) continue;
      const parts = (SINGLE_NUMERIC_CELL_RE.test(raw)
        ? [raw]
        : raw.split(MULTI_VALUE_SPLIT_RE))
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > 0) {
        axes.push({ axis: axis.label, values: parts });
        axesSink.add(axis.label);
      }
    }
    return axes;
  }

  private cartesianAttributes(
    axes: Array<{ axis: string; values: string[] }>,
  ): Array<Record<string, string>> {
    let acc: Array<Record<string, string>> = [{}];
    for (const { axis, values } of axes) {
      const next: Array<Record<string, string>> = [];
      for (const base of acc) {
        for (const val of values) {
          next.push({ ...base, [axis]: val });
        }
      }
      acc = next;
    }
    return acc;
  }

  private kitchenRowOf(node: ParsedProductNode): KitchenRow {
    return {
      type: parseProductTypeCell(node.product_type),
      station:
        node.kitchen_station === CELL_NULL_MARKER ? null : node.kitchen_station,
      trackInventory: node.track_inventory,
      kdsDelivery: parseKdsDeliveryCell(node.kds_delivery, CELL_NULL_MARKER),
    };
  }

  private nextUniqueSku(base: string, occupied: ReadonlySet<string>): string {
    let n = 1;
    let candidate = `${base}-${n}`;
    while (occupied.has(candidate.toLowerCase())) {
      n++;
      candidate = `${base}-${n}`;
    }
    return candidate;
  }

  private toBulkProductPayload(node: ParsedProductNode): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      name: node.name,
      base_price: Number.isFinite(node.base_price) ? node.base_price : 0,
    };
    if (node.sku) payload.sku = node.sku;
    if (node.cost_price !== undefined) payload.cost_price = node.cost_price;
    if (node.stock_quantity !== undefined && node.variants.length === 0) {
      payload.stock_quantity = node.stock_quantity;
    }
    if (node.barcode) payload.barcode = node.barcode;
    if (node.brand_name) payload.brand_name = node.brand_name;
    if (node.category_names?.length) {
      payload.category_names = node.category_names;
    }
    if (node.description) payload.description = node.description;
    if (node.product_type) payload.product_type = node.product_type;
    if (node.kitchen_station) payload.kitchen_station = node.kitchen_station;
    if (node.kds_delivery) payload.kds_delivery = node.kds_delivery;
    if (node.track_inventory !== undefined) {
      payload.track_inventory = node.track_inventory;
    }
    if (node.is_on_sale !== undefined) payload.is_on_sale = node.is_on_sale;
    if (node.sale_price !== undefined) payload.sale_price = node.sale_price;
    if (node.tax_category_names?.length) {
      payload.tax_category_names = node.tax_category_names;
    }
    if (node.weight !== undefined) payload.weight = node.weight;
    if (node.variants.length > 0) {
      payload.variants = node.variants.map((v) => ({
        sku: v.sku,
        name: v.name,
        attributes: v.attributes,
        ...(v.price_override !== undefined
          ? { price_override: v.price_override }
          : {}),
        ...(v.cost_price !== undefined ? { cost_price: v.cost_price } : {}),
        ...(v.stock_quantity !== undefined
          ? { stock_quantity: v.stock_quantity }
          : {}),
        ...(v.barcode ? { barcode: v.barcode } : {}),
        ...(v.is_on_sale !== undefined ? { is_on_sale: v.is_on_sale } : {}),
        ...(v.sale_price !== undefined ? { sale_price: v.sale_price } : {}),
      }));
    }
    return payload;
  }
}
