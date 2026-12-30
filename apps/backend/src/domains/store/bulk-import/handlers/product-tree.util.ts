import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import {
  CELL_NULL_MARKER,
  isNullCellText,
  parseBooleanCell,
} from '../../products/services/product-type-cell.util';
import type {
  BulkImportRowIssue,
  BulkProductVariantsSummary,
} from '../bulk-import.types';
import type { BulkColumnMapperService } from '../services/bulk-column-mapper.service';

/**
 * Product tree of the products bulk import (F7), as pure functions: the
 * legacy handler (`ProductsBulkImportHandler.dryRun`) and the universal
 * importer (u3-03, `products-import-target.adapter.ts`) build the SAME
 * parent → variants tree from the same rows (odd/tasks/importador-universal.md
 * §5.3.1 «Variantes»). Moved verbatim out of the handler; no behaviour change.
 *
 * Patterns:
 * - explicit `parent_sku` (parent in the file, before or after, or in the store);
 * - A: contiguous variant rows (`row_type` variant, or blank name + attributes);
 * - B: several values in one cell (`Talla: S; M; L`) expand into variants;
 * - C: one row per combination under a repeated product name.
 */

/** Value parsers of the bulk mapper the tree needs (pure methods). */
export type ProductTreeParsers = Pick<
  BulkColumnMapperService,
  'parseMoney' | 'parseInteger' | 'parseBoolean'
>;

/** One input row: its sheet row number and its values by canonical field. */
export interface ProductTreeRawRow {
  row_number: number;
  mapped: Record<string, string>;
}

/** `row_type` values that mark a contiguous variant row (compared with `headerKey`). */
export const PRODUCT_VARIANT_ROW_TYPE_VALUES: readonly string[] = [
  'variante',
  'variant',
  'hija',
  'subproducto',
  'si',
  'true',
];

export interface ParsedVariantItem {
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

export interface ParsedProductNode {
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

export interface StoreProductRef {
  id: number;
  sku: string;
  name: string;
  base_price: number;
  has_multiple_price_tiers: boolean;
  /** Solo los lee la vista previa del handler; el árbol no los usa. */
  product_type?: string | null;
  kds_id?: number | null;
  kds_delivery?: boolean | null;
  paper_delivery?: boolean | null;
}

export const DIRECT_VARIANT_AXES: Array<{ field: string; label: string }> = [
  { field: 'variant_size', label: 'Talla' },
  { field: 'variant_color', label: 'Color' },
  { field: 'variant_diameter', label: 'Diámetro' },
  { field: 'variant_material', label: 'Material' },
];

/**
 * Only `;` and `|` separate several values in one cell: commas and slashes
 * belong to real values ("37,5", "1/2", "Algodón/Poliéster").
 */
export const MULTI_VALUE_SPLIT_RE = /\s*[;|]\s*/;
/** A cell like "1/2", "37,5" or "10.5" is one measure, never a list. */
export const SINGLE_NUMERIC_CELL_RE = /^\d+([/,.]\d+)?$/;

/** What `rawRows` cannot tell when it is only a part of its table. */
export interface ProductTreeTableFacts {
  /** Some row of the table, here or not, uses `parent_sku`. */
  has_parent_sku?: boolean;
  /** Names (`headerKey`) that two or more rows of the table carry. */
  repeated_names?: ReadonlySet<string>;
}

/**
 * Builds the parent->variants product tree (F7):
 * - Explicit `parent_sku` links variants to their parent row (before or after).
 * - Missing `parent_sku` parent -> flagged as orphan variant (never invented!).
 * - Multi-value attribute columns (`Talla: S, M, L`) expand into child variants.
 * - Repeated product names with distinct attribute columns (`Talla`/`Color`)
 *   group under ONE parent product with all combinations as child variants.
 */
export function buildProductTree(
  rawRows: readonly ProductTreeRawRow[],
  storeProductBySku: ReadonlyMap<string, StoreProductRef>,
  parsers: ProductTreeParsers,
  table: ProductTreeTableFacts = {},
): {
  nodes: ParsedProductNode[];
  expandedFromColumns: boolean;
  attributeAxes: Set<string>;
  orphanVariants: BulkProductVariantsSummary['orphan_variants'];
} {
  const attributeAxes = new Set<string>();
  const orphanVariants: BulkProductVariantsSummary['orphan_variants'] = [];
  let expandedFromColumns = false;

  const hasExplicitParentCol =
    table.has_parent_sku === true || rawRows.some((r) => !!r.mapped['parent_sku']);
  const hasRowTypeCol = rawRows.some((r) => !!r.mapped['row_type']);

  // Pass 1: index explicit parent rows by SKU when parent_sku is used
  const parentBySku = new Map<string, ParsedProductNode>();
  const nodes: ParsedProductNode[] = [];
  const groupedByName = new Map<string, ParsedProductNode>();
  let lastParent: ParsedProductNode | null = null;

  if (hasExplicitParentCol) {
    // Pre-create parent nodes so child rows can appear before OR after parent
    for (const row of rawRows) {
      if (row.mapped['parent_sku']) continue;
      const node = parseBaseProductNode(parsers, row.row_number, row.mapped);
      nodes.push(node);
      if (node.sku && !parentBySku.has(node.sku.toLowerCase())) {
        parentBySku.set(node.sku.toLowerCase(), node);
      }
    }

    for (const row of rawRows) {
      const parentSku = row.mapped['parent_sku']?.trim();
      if (!parentSku) continue;
      const attrs = extractRowAttributes(row.mapped, attributeAxes);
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
        const orphanNode = parseBaseProductNode(parsers, 
          row.row_number,
          row.mapped,
        );
        orphanNode.is_orphan_variant = true;
        orphanNode.orphan_parent_sku = parentSku;
        nodes.push(orphanNode);
        continue;
      }
      parent.variants.push(
        buildVariantItem(parsers, row.row_number, row.mapped, parent, attrs),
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
  for (const row of rawRows) {
    const key = headerKey((row.mapped['name'] ?? '').trim());
    if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  for (const row of rawRows) {
    const m = row.mapped;
    const rowTypeNorm = m['row_type'] ? headerKey(m['row_type']) : '';
    const isMarkedVariant =
      hasRowTypeCol &&
      PRODUCT_VARIANT_ROW_TYPE_VALUES.includes(rowTypeNorm);

    const multiAxisValues = extractMultiValueAttributes(
      m,
      attributeAxes,
    );
    const singleAttrs = extractRowAttributes(m, attributeAxes);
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
        const orphanNode = parseBaseProductNode(parsers, row.row_number, m);
        orphanNode.is_orphan_variant = true;
        orphanNode.orphan_parent_sku = '(sin padre previo)';
        nodes.push(orphanNode);
        continue;
      }
      lastParent.variants.push(
        buildVariantItem(parsers, row.row_number, m, lastParent, singleAttrs),
      );
      lastParent.source_rows.push(row.row_number);
      continue;
    }

    // Pattern B: Column-list expansion (e.g. Talla="S, M, L" x Color="Rojo, Azul")
    if (multiAxisValues.some((axis) => axis.values.length > 1)) {
      expandedFromColumns = true;
      const parent = parseBaseProductNode(parsers, row.row_number, m);
      const combos = cartesianAttributes(multiAxisValues);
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
    const nameKey = headerKey(name);
    const nameIsRepeated =
      (nameCounts.get(nameKey) ?? 0) >= 2 ||
      table.repeated_names?.has(nameKey) === true;
    if (name && hasAttrs && nameIsRepeated) {
      const existingParent = groupedByName.get(nameKey);
      if (existingParent) {
        // Promote existing parent's own attributes into its first variant if needed
        existingParent.variants.push(
          buildVariantItem(parsers, 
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
      const parent = parseBaseProductNode(parsers, row.row_number, m);
      const firstVariant = buildVariantItem(parsers, 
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
    const node = parseBaseProductNode(parsers, row.row_number, m);
    nodes.push(node);
    lastParent = node;
    if (node.name) {
      groupedByName.set(headerKey(node.name), node);
    }
  }

  return { nodes, expandedFromColumns, attributeAxes, orphanVariants };
}

export function parseBaseProductNode(
  parsers: ProductTreeParsers,
  rowNumber: number,
  m: Record<string, string>,
): ParsedProductNode {
  const issues: BulkImportRowIssue[] = [];
  const name = (m['name'] ?? '').trim();
  const sku = (m['sku'] ?? '').trim();

  const parsedPrice = parsers.parseMoney(m['base_price']);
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
    const parsed = parsers.parseMoney(m['cost_price']);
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
    const parsed = parsers.parseInteger(m['stock_quantity']);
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
    ? (parsers.parseBoolean(m['track_inventory']) ??
      parseBooleanCell(m['track_inventory']) ??
      undefined)
    : undefined;

  const isOnSale = m['is_on_sale']
    ? (parsers.parseBoolean(m['is_on_sale']) ?? undefined)
    : undefined;

  const salePrice = m['sale_price']
    ? (parsers.parseMoney(m['sale_price']) ?? undefined)
    : undefined;

  const weight = m['weight']
    ? (parsers.parseMoney(m['weight']) ?? undefined)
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

export function buildVariantItem(
  parsers: ProductTreeParsers,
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

  const parsedPrice = parsers.parseMoney(m['base_price']);
  const priceOverride =
    parsedPrice !== null && parsedPrice > 0 ? parsedPrice : undefined;
  const costPrice = m['cost_price']
    ? (parsers.parseMoney(m['cost_price']) ?? undefined)
    : undefined;
  const stockQuantity = m['stock_quantity']
    ? (parsers.parseInteger(m['stock_quantity']) ?? undefined)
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
      ? (parsers.parseBoolean(m['is_on_sale']) ?? undefined)
      : undefined,
    sale_price: m['sale_price']
      ? (parsers.parseMoney(m['sale_price']) ?? undefined)
      : undefined,
  };
}

export function extractRowAttributes(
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

export function extractMultiValueAttributes(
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

export function cartesianAttributes(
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

export function toBulkProductPayload(node: ParsedProductNode): Record<string, unknown> {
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
