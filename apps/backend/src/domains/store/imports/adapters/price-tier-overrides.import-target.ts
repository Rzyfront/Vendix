import { HttpException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  RequestContextService,
  type RequestContext,
} from '../../../../common/context/request-context.service';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { UpsertProductPriceTierOverrideDto } from '../../price-tiers/dto';
import type { PriceTiersService } from '../../price-tiers/price-tiers.service';
import { resolvePackSize } from '../../products/services/packaging.util';
import { resolveTierPricingCostAnchor } from '../../products/services/tier-margin.util';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
} from '../common/import-tenant-sql';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../contracts/imports-contract';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
  type ProbeEntityTable,
  type RevertItemReference,
} from '../revert/posterior-activity.probe';
import { computeImportAfterHash } from './bulk-import-target.adapter';
import { contextStoreId, declareReferences } from './import-adapter.helpers';

/**
 * Price-list target of the universal importer (odd/tasks/importador-universal
 * .md §5.3.1 row «Listas de precio», H13, §9.3 rows `created`/`updated`;
 * unit u3-08).
 *
 * - Writes through the SAME writer as the price-tier screen,
 *   `PriceTiersService.upsertProductOverride` (C1, D4), with the additive
 *   `{ tx: ctx.tx }`: the override is written inside the runner's page
 *   transaction (`undo: 'exact'`), with the store explicit.
 * - A row is (SKU of a product or a variant, list name or code, price /
 *   margin / units per package). An existing override of the same product,
 *   variant and list is updated; otherwise one is created.
 * - Undo, in the item's Serializable transaction: `created` →
 *   `removeProductOverride(…, { tx })`, which only deletes the override of a
 *   product of the run's store; `updated` → the three price columns go back
 *   to `before`. Both only while the override still hashes to `after_hash`
 *   (a later price change blocks with `changed_after_import`, C9).
 */

// ─── Catalog ────────────────────────────────────────────────────────────────

/** Columns of `product_price_tier_overrides` the row writes (`after`, `after_hash`). */
export const PRICE_TIER_OVERRIDE_TRACKED_COLUMNS = [
  'override_price',
  'override_profit_margin',
  'override_units_per_package',
] as const;

/** `product_price_tier_overrides` has no `store_id`: the store is the product's. */
export const PRICE_TIER_OVERRIDE_ENTITY_TABLE: ProbeEntityTable = {
  table: 'product_price_tier_overrides',
  via: { table: 'products', fk: 'product_id', tenant: 'store_id' },
};

/** Column limits of `product_price_tier_overrides` (schema.prisma). */
const MAX_PRICE = 9_999_999_999.99; // Decimal(12, 2)
const MAX_MARGIN = 999.99; // Decimal(5, 2)

export const PRICE_TIER_OVERRIDE_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'sku',
    label: 'SKU',
    type: 'string',
    required: true,
    max_length: 100,
    synonyms: ['sku', 'codigo', 'código', 'referencia', 'ref', 'codigo producto', 'código del producto', 'sku variante'],
    examples: ['CAM-001', 'CAM-001-XL'],
    description: 'SKU del producto o de la variante a la que aplica el precio de la lista.',
  },
  {
    key: 'price_tier',
    label: 'Lista de precio',
    type: 'reference',
    required: true,
    max_length: 255,
    synonyms: ['lista', 'lista de precio', 'lista de precios', 'tarifa', 'nivel de precio', 'presentacion', 'presentación', 'price tier', 'price list'],
    examples: ['Mayorista'],
    description: 'Nombre o código de una lista de precio activa de la tienda.',
  },
  {
    key: 'override_price',
    label: 'Precio en la lista',
    type: 'money',
    required: false,
    synonyms: ['precio', 'precio lista', 'precio de lista', 'precio mayorista', 'valor', 'precio paquete', 'price'],
    examples: ['12000'],
    description: 'Precio del paquete completo en esta lista; gana sobre la regla de la lista.',
  },
  {
    key: 'override_profit_margin',
    label: 'Margen (%)',
    type: 'percent',
    required: false,
    synonyms: ['margen', 'margen %', 'margen de ganancia', 'utilidad %'],
    examples: ['25'],
    description: 'Margen sobre el costo del paquete; si viene con precio, gana el precio.',
  },
  {
    key: 'override_units_per_package',
    label: 'Unidades por paquete',
    type: 'integer',
    required: false,
    synonyms: ['unidades por paquete', 'unidades por empaque', 'empaque', 'unidades x paquete'],
    examples: ['12'],
    description: 'Unidades que trae el paquete para este producto (2 o más).',
  },
];

/** The SKU points at a product of the store (a missing one fails the row). */
const RELATIONS: readonly RelationSpec[] = [
  {
    field: 'sku',
    target: 'products',
    target_field: 'sku',
    cardinality: 'many_to_one',
    on_missing: 'error',
    required: true,
  },
];

/** Copy keys of the undo outcomes (the history screen builds the text, §4.4). */
export const PRICE_TIER_OVERRIDE_REVERT_MESSAGE_KEYS = {
  removed: 'imports.revert.price_tier_overrides.removed',
  restored: 'imports.revert.price_tier_overrides.restored',
} as const;

/** Same text as the writer's PRODUCT_TIERS_VARIANTS_EXCLUSIVE rule. */
const SALE_UNIT_WITH_VARIANTS =
  'Multi-tarifa y variantes son excluyentes: una presentación de venta no aplica a un producto con variantes';

// ─── Helpers ────────────────────────────────────────────────────────────────

type RawClient = Parameters<typeof importScopedQueryRaw>[0];

const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out === '' ? null : out;
}

function number(value: unknown): number | null | 'invalid' {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : 'invalid';
}

const twoDecimals = (n: number): boolean => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;

/** Accent- and case-insensitive key of a list name or code. */
function looseKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const toId = (value: unknown): number => Number(value);

function rows<T>(db: unknown, query: ImportScopedSql): Promise<T[]> {
  return importScopedQueryRaw<T[]>(db as RawClient, query);
}

function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') {
    const withJson = value as { toJSON?: () => unknown };
    if (typeof withJson.toJSON === 'function') return withJson.toJSON();
  }
  return value;
}

/** Business error of the writer (its 400/404/409), not a database failure. */
function writerErrorMessage(error: unknown): string | null {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    if (typeof response === 'string') return response;
    const message = (response as { message?: unknown })?.message;
    if (Array.isArray(message)) return message.join('; ');
    if (typeof message === 'string') return message;
    return error.message;
  }
  return null;
}

/** What a row asks for, already checked. */
interface ParsedRow {
  sku: string;
  tier: string;
  price: number | null;
  margin: number | null;
  units: number | null;
}

/** Product or variant a SKU resolves to in the store. */
interface SkuRef {
  product_id: number;
  variant_id: number | null;
  /** The product has variants (a sale-unit list never applies to it). */
  has_variants: boolean;
  /** Cost the writer derives a price from a margin with (variant, else product). */
  unit_cost: number;
  /** `products.price_unit_quantity` (the writer's priced units without a pack). */
  price_unit_quantity: number | null;
}

interface TierRef {
  id: number;
  name: string;
  kind: string;
  is_active: boolean;
  units_per_package: number | null;
}

interface OverrideRef {
  id: number;
  override_price: string | null;
  override_profit_margin: string | null;
  override_units_per_package: number | null;
}

interface Catalog {
  /** Every product or variant of the store with that SKU (more than one is ambiguous). */
  skus: Map<string, SkuRef[]>;
  tiers: Map<string, TierRef[]>;
  overrides: Map<string, OverrideRef>;
}

const overrideKey = (productId: number, variantId: number | null, tierId: number): string =>
  `${productId}:${variantId ?? 'base'}:${tierId}`;

type Resolution =
  | {
      ok: true;
      parsed: ParsedRow;
      sku: SkuRef;
      tier: TierRef;
      existing: OverrideRef | null;
      /** Exactly what the writer receives for this row. */
      dto: UpsertProductPriceTierOverrideDto;
      issues: ImportRowIssue[];
    }
  | { ok: false; issues: ImportRowIssue[] };

// ─── Adapter ────────────────────────────────────────────────────────────────

export class PriceTierOverridesImportTarget implements ImportTargetHandler {
  private readonly logger = new Logger(PriceTierOverridesImportTarget.name);

  readonly key = 'price_tier_overrides' as const;
  readonly movements: readonly MovementKind[] = ['create', 'update'];
  readonly fields = PRICE_TIER_OVERRIDE_IMPORT_FIELDS;
  readonly relations = RELATIONS;
  /** A product created by the same run loads first (§5.4). */
  readonly dependsOn = ['products'] as const;
  readonly matchKeys = [['sku', 'price_tier']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.price_tier_overrides.load;
  readonly revertPermission =
    IMPORT_TARGET_PERMISSIONS.price_tier_overrides.revert as readonly string[];
  readonly atomicity = 'page' as const;
  /** The writer takes `ctx.tx` (§5.3.1). */
  readonly undo = 'exact' as const;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly writer: PriceTiersService,
  ) {}

  /** D13: only stock and accounting are high impact. */
  impact(): 'low' {
    return 'low';
  }

  // ── Parsing and catalog ────────────────────────────────────────────────────

  private parse(data: Record<string, unknown>): { parsed?: ParsedRow; issues: ImportRowIssue[] } {
    const issues: ImportRowIssue[] = [];
    const sku = text(data.sku);
    if (!sku) issues.push(issue('sku', 'required', 'El SKU es obligatorio'));
    const tier = text(data.price_tier);
    if (!tier) issues.push(issue('price_tier', 'required', 'La lista de precio es obligatoria'));

    const price = number(data.override_price);
    if (price === 'invalid' || (typeof price === 'number' && (price < 0 || price > MAX_PRICE || !twoDecimals(price)))) {
      issues.push(issue('override_price', 'invalid', 'El precio debe ser un monto mayor o igual a 0, con máximo dos decimales'));
    } else if (price === 0) {
      // The writer reads a price of 0 as «no price» and falls back to the
      // list rule: say so instead of ignoring the cell in silence.
      issues.push(issue('override_price', 'invalid', 'Un precio de 0 no se guarda: deja la celda vacía para usar la regla de la lista'));
    }
    const margin = number(data.override_profit_margin);
    if (margin === 'invalid' || (typeof margin === 'number' && (margin < 0 || margin > MAX_MARGIN || !twoDecimals(margin)))) {
      issues.push(issue('override_profit_margin', 'invalid', 'El margen debe ser un porcentaje entre 0 y 999,99'));
    }
    const units = number(data.override_units_per_package);
    if (units === 'invalid' || (typeof units === 'number' && (!Number.isInteger(units) || units < 2))) {
      issues.push(issue('override_units_per_package', 'invalid', 'Las unidades por paquete deben ser un número entero de 2 o más'));
    }
    if (price === null && margin === null && units === null) {
      issues.push(issue('override_price', 'required', 'Indica el precio, el margen o las unidades por paquete de la lista'));
    }
    if (issues.length > 0) return { issues };
    return {
      parsed: {
        sku: sku as string,
        tier: tier as string,
        price: price as number | null,
        margin: margin as number | null,
        units: units as number | null,
      },
      issues,
    };
  }

  /** SKUs → product or variant, the store's lists and the overrides they already have. */
  private async loadCatalog(db: unknown, storeId: number, parsed: ParsedRow[]): Promise<Catalog> {
    const store = { store_id: storeId };
    const skus = new Map<string, SkuRef[]>();
    const add = (sku: string, ref: SkuRef): void => {
      skus.set(sku, [...(skus.get(sku) ?? []), ref]);
    };
    const unique = [...new Set(parsed.map((p) => p.sku))];
    if (unique.length > 0) {
      // Every match is kept: a SKU shared by two products, two variants or a
      // product and a variant fails the row as ambiguous instead of pricing
      // whichever comes first.
      const products = await rows<{
        id: number;
        sku: string;
        has_variants: boolean;
        cost_price: string | null;
        price_unit_quantity: string | number | null;
      }>(
        db,
        importScopedSql`
          SELECT p."id", p."sku", p."cost_price"::text AS cost_price, p."price_unit_quantity",
            EXISTS (SELECT 1 FROM "product_variants" v WHERE v."product_id" = p."id") AS has_variants
          FROM "products" p
          WHERE ${tenantSql(store, 'p')} AND p."sku" = ANY(${unique}::text[])
            AND p."state"::text <> 'archived'
          ORDER BY p."id"`,
      );
      for (const p of products) {
        add(p.sku, {
          product_id: toId(p.id),
          variant_id: null,
          has_variants: Boolean(p.has_variants),
          unit_cost: Number(p.cost_price ?? 0),
          price_unit_quantity: p.price_unit_quantity === null ? null : Number(p.price_unit_quantity),
        });
      }
      const variants = await rows<{
        id: number;
        sku: string;
        product_id: number;
        unit_cost: string | null;
        price_unit_quantity: string | number | null;
      }>(
        db,
        importScopedSql`
          SELECT v."id", v."sku", v."product_id",
            COALESCE(v."cost_price", p."cost_price")::text AS unit_cost, p."price_unit_quantity"
          FROM "product_variants" v
          JOIN "products" p ON p."id" = v."product_id"
          WHERE ${tenantSql(store, 'p')} AND v."sku" = ANY(${unique}::text[])
            AND p."state"::text <> 'archived'
          ORDER BY v."id"`,
      );
      for (const v of variants) {
        add(v.sku, {
          product_id: toId(v.product_id),
          variant_id: toId(v.id),
          has_variants: true,
          unit_cost: Number(v.unit_cost ?? 0),
          price_unit_quantity: v.price_unit_quantity === null ? null : Number(v.price_unit_quantity),
        });
      }
    }

    const tiers = new Map<string, TierRef[]>();
    const tierRows = await rows<{
      id: number;
      name: string;
      code: string | null;
      kind: string;
      is_active: boolean;
      units_per_package: number | null;
    }>(
      db,
      importScopedSql`
        SELECT t."id", t."name", t."code", t."kind"::text AS kind, t."is_active", t."units_per_package"
        FROM "price_tiers" t
        WHERE ${tenantSql(store, 't')}
        ORDER BY t."id"`,
    );
    for (const t of tierRows) {
      const ref: TierRef = {
        id: toId(t.id),
        name: t.name,
        kind: t.kind,
        is_active: Boolean(t.is_active),
        units_per_package: t.units_per_package === null ? null : Number(t.units_per_package),
      };
      for (const key of new Set([t.name, t.code].filter((v): v is string => !!v).map(looseKey))) {
        tiers.set(key, [...(tiers.get(key) ?? []), ref]);
      }
    }

    const overrides = new Map<string, OverrideRef>();
    const productIds = [...new Set([...skus.values()].flat().map((s) => s.product_id))];
    if (productIds.length > 0 && tierRows.length > 0) {
      const found = await rows<{
        id: number;
        product_id: number;
        variant_id: number | null;
        price_tier_id: number;
        override_price: string | null;
        override_profit_margin: string | null;
        override_units_per_package: number | null;
      }>(
        db,
        importScopedSql`
          SELECT o."id", o."product_id", o."variant_id", o."price_tier_id",
            o."override_price"::text AS override_price,
            o."override_profit_margin"::text AS override_profit_margin,
            o."override_units_per_package"
          FROM "product_price_tier_overrides" o
          JOIN "products" p ON p."id" = o."product_id"
          WHERE ${tenantSql(store, 'p')} AND o."product_id" = ANY(${productIds}::int[])`,
      );
      for (const o of found) {
        overrides.set(overrideKey(toId(o.product_id), o.variant_id === null ? null : toId(o.variant_id), toId(o.price_tier_id)), {
          id: toId(o.id),
          override_price: o.override_price,
          override_profit_margin: o.override_profit_margin,
          override_units_per_package: o.override_units_per_package === null ? null : Number(o.override_units_per_package),
        });
      }
    }
    return { skus, tiers, overrides };
  }

  /** Row → product, list and current override, with every row-level rule. */
  private resolve(row: ImportStagingRow, catalog: Catalog): Resolution {
    const { parsed, issues } = this.parse(row.data);
    if (!parsed) return { ok: false, issues };
    const matches = catalog.skus.get(parsed.sku) ?? [];
    if (matches.length === 0) {
      return { ok: false, issues: [issue('sku', 'not_found', `No hay un producto ni una variante con el SKU «${parsed.sku}» en la tienda`)] };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        issues: [
          issue(
            'sku',
            'ambiguous',
            `El SKU «${parsed.sku}» lo tienen varios productos o variantes de la tienda; deja un SKU único para saber a cuál aplicar el precio`,
          ),
        ],
      };
    }
    const sku = matches[0];
    const candidates = catalog.tiers.get(looseKey(parsed.tier)) ?? [];
    if (candidates.length === 0) {
      return { ok: false, issues: [issue('price_tier', 'not_found', `No hay una lista de precio «${parsed.tier}» en la tienda; créala en Listas de precio`)] };
    }
    // An inactive list never shadows the active one with the same name or code.
    const active = candidates.filter((t) => t.is_active);
    if (active.length > 1 || (active.length === 0 && candidates.length > 1)) {
      return {
        ok: false,
        issues: [
          issue(
            'price_tier',
            'ambiguous',
            `Hay varias listas que se llaman o tienen el código «${parsed.tier}»; cambia el nombre o el código de una de ellas en Listas de precio`,
          ),
        ],
      };
    }
    const tier = active[0] ?? candidates[0];
    if (!tier.is_active) {
      return { ok: false, issues: [issue('price_tier', 'inactive', `La lista «${tier.name}» está inactiva; reactívala en Listas de precio`)] };
    }
    if (tier.kind === 'sale_unit' && sku.has_variants) {
      return { ok: false, issues: [issue('price_tier', 'variants_exclusive', SALE_UNIT_WITH_VARIANTS)] };
    }
    const existing = catalog.overrides.get(overrideKey(sku.product_id, sku.variant_id, tier.id)) ?? null;
    const dto = this.toDto(parsed, sku, existing);
    const problem = this.writeProblem(dto, sku, tier, existing);
    if (problem) return { ok: false, issues: [problem] };
    return { ok: true, parsed, sku, tier, existing, dto, issues };
  }

  /**
   * What the writer would store, computed with ITS rules (same pack-size
   * cascade and cost anchor): a value the columns cannot hold fails the row
   * here, in the preview and again in the load, instead of a database
   * error that would abort the whole page.
   */
  private writeProblem(
    dto: UpsertProductPriceTierOverrideDto,
    sku: SkuRef,
    tier: TierRef,
    existing: OverrideRef | null,
  ): ImportRowIssue | null {
    // The writer derives the price from the margin over the cost: without a
    // cost it stores no price (and an update would erase the current one).
    if (dto.override_price == null && dto.override_profit_margin != null && !(sku.unit_cost > 0)) {
      return issue(
        'override_profit_margin',
        'margin_without_cost',
        'El producto no tiene costo: el precio no se puede calcular desde el margen; indica el precio de la lista',
      );
    }
    const packSize = resolvePackSize(
      tier.units_per_package,
      dto.override_units_per_package ?? existing?.override_units_per_package,
    );
    const stored = resolveTierPricingCostAnchor({
      unitCost: sku.unit_cost,
      packSize,
      priceUnitQuantity: sku.price_unit_quantity,
      overridePrice: dto.override_price,
      overrideMargin: dto.override_profit_margin,
    });
    if (stored.override_profit_margin !== null && Math.abs(stored.override_profit_margin) > MAX_MARGIN) {
      return issue(
        'override_price',
        'derived_margin_out_of_range',
        `Con el costo del producto, este precio da un margen de ${stored.override_profit_margin} %, por encima del máximo de 999,99 %; revisa el precio de la lista o el costo del producto`,
      );
    }
    if (stored.override_price !== null && stored.override_price > MAX_PRICE) {
      return issue(
        'override_profit_margin',
        'derived_price_out_of_range',
        'Con el costo del producto, este margen da un precio mayor al máximo permitido; revisa el margen o el costo del producto',
      );
    }
    return null;
  }

  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const storeId = this.requestStoreId();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const parsedAll = subset.flatMap((row) => (row.action === 'skip' ? [] : this.parse(row.data).parsed ?? []));
    const catalog = await this.loadCatalog(this.prisma.withoutScope(), storeId, parsedAll);

    const seen = new Map<string, ImportStagingRow>();
    return subset.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      }
      const resolution = this.resolve(row, catalog);
      if (!resolution.ok) {
        return { row_id: row.id, status: 'error', action: 'error', existing_id: null, issues: resolution.issues };
      }
      const { sku, tier, existing } = resolution;
      const issues = [...resolution.issues];
      const key = overrideKey(sku.product_id, sku.variant_id, tier.id);
      const first = seen.get(key);
      if (first) {
        issues.push(issue('sku', 'duplicate_in_file', `El SKU se repite para la misma lista en otra fila del archivo (${first.row_ref})`));
      } else {
        seen.set(key, row);
      }
      if (scope.movement === 'create' && existing) {
        issues.push(issue('sku', 'exists_in_store', 'Este producto ya tiene precio en esa lista; para cambiarlo usa «Actualizar»'));
      }
      if (scope.movement === 'update' && !existing) {
        issues.push(issue('sku', 'not_found_for_update', 'Este producto no tiene precio en esa lista para actualizar'));
      }
      const hasError = issues.some((i) => i.severity === 'error');
      return {
        row_id: row.id,
        status: hasError ? 'error' : 'valid',
        action: hasError ? 'error' : existing ? 'update' : 'create',
        existing_id: existing?.id ?? null,
        issues,
      };
    });
  }

  /** Store of the request context (API or the worker's `runIsolated`). */
  private requestStoreId(): number {
    const storeId = contextStoreId();
    if (storeId === null) {
      throw new Error('price tier overrides import target needs a store in the request context');
    }
    return storeId;
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Writes one page through the shared writer inside `ctx.tx`. Existence is
   * checked again first: a row whose override appeared (or vanished) since
   * the preview fails instead of turning a creation into an overwrite. Each
   * row runs under its own savepoint, so a rejected row leaves the page
   * transaction usable.
   */
  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    // The writer reads the store from the request context: it must be the
    // run's (the worker's `runIsolated(snapshot)`), never another one.
    const storeId = this.requestStoreId();
    if (storeId !== snapshot.store_id) {
      throw new Error(`price tier overrides import: request context store ${storeId} is not the run store ${snapshot.store_id}`);
    }
    const parsedAll = stagingRows.flatMap((row) =>
      row.action === 'skip' || row.status === 'excluded' ? [] : this.parse(row.data).parsed ?? [],
    );
    const catalog = await this.loadCatalog(tx, storeId, parsedAll);
    const written = new Set<string>();
    const results: ApplyRowResult[] = [];
    let savepoints = 0;

    for (const row of stagingRows) {
      const rowId = BigInt(row.id);
      const fail = (code: string, message: string, field?: string): void => {
        results.push({ row_id: rowId, status: 'error', error: { code, message, ...(field ? { field } : {}) } });
      };
      if (row.action === 'skip' || row.status === 'excluded') {
        results.push({ row_id: rowId, status: 'skipped' });
        continue;
      }
      if (row.action === 'error' || row.status === 'error') {
        const first = (row.issues ?? []).find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid_row', first?.message ?? 'La fila tiene errores; corrígela en Revisar', first?.field);
        continue;
      }
      const resolution = this.resolve(row, catalog);
      if (!resolution.ok) {
        const first = resolution.issues.find((i) => i.severity === 'error');
        fail(first?.code ?? 'invalid_row', first?.message ?? 'Fila inválida', first?.field);
        continue;
      }
      const { sku, tier, existing, dto } = resolution;
      const key = overrideKey(sku.product_id, sku.variant_id, tier.id);
      if (written.has(key)) {
        fail('duplicate_in_file', 'El SKU se repite para la misma lista en otra fila del archivo', 'sku');
        continue;
      }
      const changed =
        (row.action === 'create' && existing !== null) ||
        (row.action === 'update' && (existing === null || (row.existing_id != null && row.existing_id !== existing.id)));
      if (changed) {
        fail('changed_since_preview', 'El precio de esta lista cambió desde la vista previa; vuelve a revisar la tabla', 'sku');
        continue;
      }

      // Own name per row, prefixed with the handler key: never shadows a
      // savepoint the runner opened around the page.
      savepoints += 1;
      const savepoint = `import_price_tier_overrides_row_${savepoints}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
      try {
        const saved = await this.writer.upsertProductOverride(sku.product_id, tier.id, dto, { tx });
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
        written.add(key);
        results.push({ row_id: rowId, status: existing ? 'updated' : 'created', entity_id: toId(saved.id) });
      } catch (error) {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        const message = writerErrorMessage(error);
        if (message === null) throw error;
        fail('writer_rejected', message);
      }
    }
    return results;
  }

  /**
   * Writer payload. On an update, what the row leaves empty keeps the current
   * value: the writer's update rewrites the three columns, and an empty cell
   * must not erase a price or a package quantity nobody asked to change.
   */
  private toDto(parsed: ParsedRow, sku: SkuRef, existing: OverrideRef | null): UpsertProductPriceTierOverrideDto {
    const dto: UpsertProductPriceTierOverrideDto = {};
    if (sku.variant_id !== null) dto.variant_id = sku.variant_id;
    let price = parsed.price;
    const margin = parsed.margin;
    if (price === null && margin === null && existing?.override_price != null) {
      price = Number(existing.override_price);
    }
    if (price === null && margin === null && existing?.override_profit_margin != null) {
      dto.override_profit_margin = Number(existing.override_profit_margin);
    }
    if (price !== null) dto.override_price = price;
    if (margin !== null) dto.override_profit_margin = margin;
    const units = parsed.units ?? existing?.override_units_per_package ?? null;
    if (units !== null) dto.override_units_per_package = units;
    return dto;
  }

  /** Tracked columns of `ids` before the write, in `ctx.tx` with the store explicit. */
  snapshotBefore(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, fields, ctx);
  }

  /** Same columns after the write (source of `after` and `after_hash`). */
  captureAfter(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, fields, ctx);
  }

  /** `after_hash` of each written override, over the same columns as `before`. */
  async computeAfterHashes(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, string>> {
    const columns = this.trackedColumns(fields);
    const after = await this.readTracked(ids, columns, ctx);
    const out: Record<number, string> = {};
    for (const [id, values] of Object.entries(after)) {
      out[Number(id)] = computeImportAfterHash(values as Record<string, unknown>, columns);
    }
    return out;
  }

  /**
   * Always the three columns, whatever subset the runner maps: the writer
   * rewrites all of them on every write (a margin derives the price, a price
   * derives the margin, units change both), so `before` and `after_hash`
   * must cover the three or the undo of a margin-only file would leave the
   * imported price in place.
   */
  private trackedColumns(_fields: string[]): string[] {
    return [...PRICE_TIER_OVERRIDE_TRACKED_COLUMNS];
  }

  private async readTracked(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const columns = this.trackedColumns(fields);
    const unique = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (unique.length === 0) return {};
    const select: Record<string, true> = { id: true };
    for (const column of columns) select[column] = true;
    // Dynamic `select` (only the requested tracked columns): the delegate is
    // typed loosely here; the tenant goes in `where` through the product.
    const delegate = ctx.tx.product_price_tier_overrides as unknown as {
      findMany(args: object): Promise<Record<string, unknown>[]>;
    };
    const found = await delegate.findMany({
      where: { id: { in: unique }, product: { store_id: ctx.snapshot.store_id } },
      select,
    });
    const out: Record<number, object> = {};
    for (const record of found) {
      const values: Record<string, unknown> = {};
      for (const column of columns) values[column] = jsonSafe(record[column]);
      out[Number(record.id)] = values;
    }
    return out;
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  /**
   * §9.3 rows `created` and `updated` (the override must still hash to
   * `after_hash`), the window and foreign items. Read only, inside `ctx.tx`;
   * database errors propagate (u3-01).
   */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  /** §9.5: a price belongs to one product (and its variant), never to the others of the run. */
  revertReferences(items: ImportRunItem[], ctx: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    return declareReferences(items, this.key, ['products'], ctx, (ids, store) => importScopedSql`
      SELECT o."id", l."entity", l."entity_id"
      FROM "product_price_tier_overrides" o
      JOIN "products" p ON p."id" = o."product_id" AND ${tenantSql(store, 'p')}
      CROSS JOIN LATERAL (VALUES ('products', o."product_id"), ('product_variants', o."variant_id")) AS l("entity", "entity_id")
      WHERE o."id" = ANY(${ids}::int[]) AND l."entity_id" IS NOT NULL`);
  }

  private async assess(
    items: ImportRunItem[],
    ctx: RevertCtx,
  ): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) {
      return { probe, blocks: items.map((item) => ({ item_id: item.id, reason: 'not_found' as const })) };
    }
    const probed = probe.probed(items).filter((item) => item.entity === this.key);
    const known = probed.filter((item) => item.action === 'created' || item.action === 'updated');
    const unknown = probed
      .filter((item) => item.action !== 'created' && item.action !== 'updated')
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const foreign = items
      .filter((item) => item.entity !== this.key)
      .map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      foreign,
      unknown,
      probe.windowExpired(items),
      await probe.notFound(known, PRICE_TIER_OVERRIDE_ENTITY_TABLE),
      await probe.changedAfterImport(known, PRICE_TIER_OVERRIDE_ENTITY_TABLE),
    );
    return { probe, blocks };
  }

  /**
   * One item at a time inside `ctx.tx` (the item's Serializable transaction):
   * the blocks are decided again first, without writing; only a free item is
   * written, and every write goes through `ctx.tx` with the store explicit.
   */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((b) => [b.item_id, b]));
    const outcomes: RevertOutcome[] = [];
    for (const item of items) {
      if (item.revert_status === 'reverted' || item.revert_status === 'not_applicable') {
        outcomes.push({
          item_id: item.id,
          status: item.revert_status,
          ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}),
        });
        continue;
      }
      const block = blocked.get(item.id);
      if (block || !probe) {
        outcomes.push(this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref));
        continue;
      }
      const storeId = probe.run.store_id;
      outcomes.push(
        item.action === 'created'
          ? await this.revertCreated(item, probe.run, ctx)
          : await this.revertUpdated(item, storeId, ctx),
      );
    }
    return outcomes;
  }

  private blockedOutcome(
    item: ImportRunItem,
    reason: RevertBlockReason,
    ref?: { ref_table: string; ref_id: number },
  ): RevertOutcome {
    if (reason === 'not_found') {
      return { item_id: item.id, status: 'not_applicable', reason, message_key: 'imports.revert.blocked.not_found' };
    }
    if (reason === 'already_reverted') {
      return { item_id: item.id, status: 'reverted', reason };
    }
    return { item_id: item.id, status: 'blocked', reason, message_key: `imports.revert.blocked.${reason}`, ...(ref ? { ref } : {}) };
  }

  /**
   * §9.4 `created`: the override goes away through the writer
   * (`removeProductOverride(…, { tx })`), which only deletes it when its
   * product is of the run's store. The writer reads the store from the
   * request context: it runs with the run's store, and a context of another
   * store fails the item without writing.
   */
  private async revertCreated(
    item: ImportRunItem,
    run: { store_id: number; organization_id: number },
    ctx: RevertCtx,
  ): Promise<RevertOutcome> {
    const current = await ctx.tx.product_price_tier_overrides.findFirst({
      where: { id: item.entity_id as number, product: { store_id: run.store_id } },
      select: { product_id: true, variant_id: true, price_tier_id: true },
    });
    if (!current) return this.blockedOutcome(item, 'not_found');
    const contextStore = contextStoreId();
    if (contextStore !== null && contextStore !== run.store_id) {
      this.logger.warn(`undo of price tier override item ${item.id}: context store ${contextStore} is not the run store ${run.store_id}; left untouched`);
      return { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    }
    const remove = () =>
      this.writer.removeProductOverride(current.product_id, current.price_tier_id, current.variant_id ?? undefined, {
        tx: ctx.tx,
        // The imported row itself, never a twin with the same natural key.
        overrideId: item.entity_id as number,
      });
    const { deleted } =
      contextStore === null
        ? await RequestContextService.runIsolated(
            { store_id: run.store_id, organization_id: run.organization_id, is_super_admin: false, is_owner: false } as RequestContext,
            remove,
          )
        : await remove();
    return deleted
      ? { item_id: item.id, status: 'reverted', message_key: PRICE_TIER_OVERRIDE_REVERT_MESSAGE_KEYS.removed }
      : this.blockedOutcome(item, 'not_found');
  }

  /** §9.4 `update`: restores the price columns of `before` (hash checked by the probe). */
  private async revertUpdated(item: ImportRunItem, storeId: number, ctx: RevertCtx): Promise<RevertOutcome> {
    if (!item.before) return this.blockedOutcome(item, 'window_expired');
    const data: Prisma.product_price_tier_overridesUpdateManyMutationInput = {};
    const decimal = (value: unknown) => (value === null ? null : new Prisma.Decimal(String(value)));
    const before = item.before;
    if ('override_price' in before) data.override_price = decimal(before.override_price);
    if ('override_profit_margin' in before) data.override_profit_margin = decimal(before.override_profit_margin);
    if ('override_units_per_package' in before) {
      const units = before.override_units_per_package;
      data.override_units_per_package = units === null ? null : Number(units);
    }
    if (Object.keys(data).length === 0) {
      return { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    }
    const { count } = await ctx.tx.product_price_tier_overrides.updateMany({
      where: { id: item.entity_id as number, product: { store_id: storeId } },
      data: { ...data, updated_at: ctx.now },
    });
    return count > 0
      ? { item_id: item.id, status: 'reverted', message_key: PRICE_TIER_OVERRIDE_REVERT_MESSAGE_KEYS.restored }
      : this.blockedOutcome(item, 'not_found');
  }
}
