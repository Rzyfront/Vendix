import { HttpException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { importScopedQueryRaw, importScopedSql, tenantSql, type ImportScopedSql } from '../../common/import-tenant-sql';
import type { ApplyCtx, ApplyRowResult, ImportTargetHandler, ImportValidateScope, RevertCtx, RowGroup } from '../../contracts/import-target-handler.types';
import type { ImportApplyRowResult } from '../../apply/import-apply.types';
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
  type RevertOutcome,
} from '../../contracts/imports-contract';
import type { ImportExistingHooks, ImportExistingVerdicts, ImportMatchRow } from '../../match/import-existing.types';
import type { AdoptedRows, ImportAdoptionHook, InterruptedRows } from '../../match/import-interrupted';
import { PosteriorActivityProbe, mergeLaterActivity, type ProbeEntityTable, type RevertItemReference } from '../../revert/posterior-activity.probe';
import { contextStoreId } from '../import-adapter.helpers';
import { blockedOutcome } from './serials-images.outcomes';

/**
 * Serial numbers target of the universal importer (odd/tasks/importador-
 * universal.md §5.3.1 row «Seriales»; unit u3-17).
 *
 * Como encargado de bodega, quiero subir la lista de IMEI o seriales de mis
 * equipos (Excel, CSV, PDF o una foto) para no escribirlos uno por uno, y
 * poder deshacerlo si me equivoqué de lista.
 *
 * - Writes through the SAME writer as today's bulk load,
 *   `InventorySerialNumbersService.bulkBackfill`, unchanged (D4). It opens its
 *   own `$transaction`: the serials are committed before their items, so the
 *   undo is `best_effort` and a load cut in between is recognised by
 *   {@link SerialNumbersImportTarget.adoptCreated} (§13.4).
 * - Its parity rule (serials in stock ≤ units on hand) is judged for the
 *   product (or variant) in its warehouse: when the file brings more serials
 *   than units, every row of that product and warehouse gets
 *   `SERIAL_PARITY_001` and none of its serials is created. If the units go
 *   down in the middle of a load of more than one page, the serials of the
 *   pages already committed stay and the remaining rows fail.
 * - Never touches stock. The undo deletes the serial while it is still in
 *   stock, where the load left it, in no document and unchanged.
 */

/** Rows a call of the writer takes: its transaction has the default 5 s. */
const SERIALS_PER_CALL = 100;

const SERIAL_MAX_LENGTH = 255;

export const SERIAL_PARITY_CODE = 'SERIAL_PARITY_001';

export const SERIAL_NUMBERS_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'sku',
    label: 'SKU',
    type: 'string',
    required: true,
    max_length: 100,
    synonyms: ['sku', 'codigo', 'código', 'referencia', 'ref', 'codigo producto', 'código del producto', 'sku producto', 'sku variante'],
    examples: ['CEL-001', 'CEL-001-NEGRO'],
    description: 'SKU del producto o de la variante a la que pertenece el serial.',
  },
  {
    key: 'location',
    label: 'Bodega',
    type: 'reference',
    required: false,
    max_length: 255,
    synonyms: ['bodega', 'ubicación', 'ubicacion', 'almacén', 'almacen', 'sede', 'sucursal', 'location', 'warehouse'],
    examples: ['Bodega Principal'],
    description: 'Nombre o código de la bodega donde está la unidad; si la tienda tiene una sola, se usa esa.',
  },
  {
    key: 'serial_number',
    label: 'Serial',
    type: 'string',
    required: true,
    max_length: SERIAL_MAX_LENGTH,
    synonyms: ['serial', 'seriales', 'serie', 'numero de serie', 'número de serie', 'no serie', 'numero serial', 'imei', 'imei 1', 'imei1', 's/n', 'serial number'],
    examples: ['356938035643809'],
    description: 'Serial o IMEI de la unidad; no se puede repetir.',
  },
  {
    key: 'warranty_expiry',
    label: 'Garantía hasta',
    type: 'date',
    required: false,
    synonyms: ['garantia', 'garantía', 'garantia hasta', 'vencimiento garantia', 'vencimiento de la garantía', 'fin de garantia', 'warranty', 'warranty expiry'],
    examples: ['2027-12-31'],
    description: 'Fecha en que vence la garantía de la unidad.',
  },
];

const RELATIONS: readonly RelationSpec[] = [
  { field: 'sku', target: 'products', target_field: 'sku', cardinality: 'many_to_one', on_missing: 'error', required: true },
  { field: 'location', target: 'locations', target_field: 'name', cardinality: 'many_to_one', on_missing: 'error' },
];

/** `inventory_serial_numbers` has no tenant column: the store is the product's. */
export const SERIAL_NUMBERS_ENTITY_TABLE: ProbeEntityTable = {
  table: 'inventory_serial_numbers',
  via: { table: 'products', fk: 'product_id', tenant: 'store_id' },
};

/** Columns of the serial that say it is still what the load left (`after_hash`). */
export const SERIAL_NUMBERS_TRACKED_COLUMNS = [
  'product_id',
  'product_variant_id',
  'serial_number',
  'status',
  'location_id',
  'batch_id',
  'cost',
  'sold_date',
  'warranty_expiry',
  'notes',
] as const;

export const SERIAL_NUMBERS_REVERT_MESSAGE_KEYS = {
  removed: 'imports.revert.serial_numbers.removed',
} as const;

// ─── Helpers ────────────────────────────────────────────────────────────────

type RawClient = Parameters<typeof importScopedQueryRaw>[0];

const query = <T>(db: unknown, sql: ImportScopedSql): Promise<T[]> => importScopedQueryRaw<T[]>(db as RawClient, sql);

const issue = (field: string, code: string, message: string): ImportRowIssue => ({ field, code, message, severity: 'error' });

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value).trim());

/** Accent- and case-insensitive key of a warehouse name or code. */
const looseKey = (value: string): string =>
  value.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();

const lower = (value: string): string => value.toLowerCase();
/** The cells of a table keep single spaces: the SKU of the product is compared the same way. */
const skuKey = (sku: string): string => lower(sku.replace(/\s+/g, ' ').trim());
const skuKeySql = (table: 'p' | 'v') => Prisma.sql`lower(btrim(regexp_replace(${Prisma.raw(`${table}."sku"`)}, '\\s+', ' ', 'g')))`;

/** `YYYY-MM-DD` of a real calendar day; `null` when it is not one. */
function calendarDay(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(value);
  if (!match) return null;
  const date = new Date(`${match[1]}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(match[1]) ? match[1] : null;
}

/** Code and message of an error the writer raised on purpose; `null` for anything else. */
function writerRejection(error: unknown): { code: string; message: string } | null {
  if (!(error instanceof HttpException)) return null;
  const body = error.getResponse();
  const read = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const code = (error as { errorCode?: unknown }).errorCode ?? read.error_code ?? read.code;
  const message = typeof body === 'string' ? body : read.message;
  return {
    code: typeof code === 'string' ? code : 'writer_rejected',
    message: typeof message === 'string' ? message : error.message,
  };
}

/**
 * Postgres refused a statement because an earlier one of the same transaction
 * failed. In this writer that one is a repeated serial: its P2002 is caught,
 * but the transaction can no longer be used.
 */
const isAbortedTransaction = (error: unknown): boolean =>
  /25P02|current transaction is aborted/i.test(
    `${String((error as { message?: unknown })?.message ?? '')} ${JSON.stringify((error as { meta?: unknown })?.meta ?? '')}`,
  );

interface ProductRef {
  product_id: number;
  variant_id: number | null;
  serialized: boolean;
  exact: string;
}

interface LocationRef {
  id: number;
  name: string;
  code: string | null;
}

interface Catalog {
  /** By lower-case SKU. */
  products: Map<string, ProductRef[]>;
  locations: LocationRef[];
}

/** A row with its product, warehouse and serial. */
interface SerialRow {
  row_id: number;
  sku: string;
  product_id: number;
  variant_id: number | null;
  location_id: number;
  serial: string;
  warranty: string | null;
}

type Resolution = { ok: true; value: SerialRow } | { ok: false; issues: ImportRowIssue[] };

/** The unit the writer judges the parity over: product or variant in a warehouse. */
const groupOf = (row: Pick<SerialRow, 'product_id' | 'variant_id' | 'location_id'>): string =>
  `${row.product_id}:${row.variant_id ?? 0}:${row.location_id}`;

const GROUP_PREFIX = 'serials:';

const REPEATED = 'El serial se repite en otra fila del archivo';
const TAKEN = 'Este serial ya está registrado; los seriales no se pueden repetir';

const parityIssue = (serials: number, units: number): ImportRowIssue =>
  issue(
    'serial_number',
    SERIAL_PARITY_CODE,
    `No puedes registrar más seriales (${serials}) que unidades en stock (${units}) de este producto en esta bodega. Estas filas no se cargan: ajusta el inventario o quita los seriales que sobran`,
  );

// ─── Handler ────────────────────────────────────────────────────────────────

export class SerialNumbersImportTarget implements ImportTargetHandler, ImportExistingHooks, ImportAdoptionHook {
  private readonly logger = new Logger(SerialNumbersImportTarget.name);

  readonly key = 'serial_numbers' as const;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = SERIAL_NUMBERS_IMPORT_FIELDS;
  readonly relations = RELATIONS;
  readonly dependsOn = ['products'] as const;
  readonly matchKeys = [['serial_number']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.serial_numbers.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.serial_numbers.revert as readonly string[];
  readonly atomicity = 'page' as const;
  readonly maxRowsPerPage = SERIALS_PER_CALL;
  /** The writer commits on its own connection. */
  readonly undo = 'best_effort' as const;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly writer: Pick<InventorySerialNumbersService, 'bulkBackfill'>,
  ) {}

  impact(): 'low' {
    return 'low';
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  private requestStoreId(): number {
    const storeId = contextStoreId();
    if (storeId === null) throw new Error('serial numbers import target needs a store in the request context');
    return storeId;
  }

  private async loadCatalog(db: unknown, storeId: number, skus: readonly string[]): Promise<Catalog> {
    const store = { store_id: storeId };
    const wanted = [...new Set(skus.map(skuKey).filter(Boolean))];
    const products = new Map<string, ProductRef[]>();
    if (wanted.length > 0) {
      const found = await query<{ product_id: number; variant_id: number | null; sku: string; serialized: boolean }>(
        db,
        importScopedSql`
          SELECT p."id" AS product_id, NULL::int AS variant_id, p."sku", p."requires_serial_numbers" AS serialized
          FROM "products" p
          WHERE ${tenantSql(store, 'p')} AND ${skuKeySql('p')} = ANY(${wanted}::text[]) AND p."state"::text <> 'archived'
          UNION ALL
          SELECT p."id", v."id", v."sku", p."requires_serial_numbers"
          FROM "product_variants" v JOIN "products" p ON p."id" = v."product_id"
          WHERE ${tenantSql(store, 'p')} AND ${skuKeySql('v')} = ANY(${wanted}::text[]) AND p."state"::text <> 'archived'
          ORDER BY 1, 2 NULLS FIRST`,
      );
      for (const row of found) {
        const key = skuKey(row.sku);
        products.set(key, [
          ...(products.get(key) ?? []),
          {
            product_id: Number(row.product_id),
            variant_id: row.variant_id === null ? null : Number(row.variant_id),
            serialized: row.serialized === true,
            exact: row.sku,
          },
        ]);
      }
    }
    const locations = await query<LocationRef>(
      db,
      importScopedSql`
        SELECT l."id", l."name", l."code" FROM "inventory_locations" l
        WHERE ${tenantSql(store, 'l')} AND l."is_active" = true ORDER BY l."id"`,
    );
    return { products, locations: locations.map((l) => ({ ...l, id: Number(l.id) })) };
  }

  private resolveLocation(value: string, locations: readonly LocationRef[]): LocationRef | ImportRowIssue {
    if (!value) {
      if (locations.length === 1) return locations[0];
      return locations.length === 0
        ? issue('location', 'not_found', 'La tienda no tiene bodegas activas')
        : issue('location', 'required', 'La tienda tiene varias bodegas: indica en cuál está la unidad');
    }
    const key = looseKey(value);
    const byCode = locations.filter((l) => l.code && looseKey(l.code) === key);
    const found = byCode.length > 0 ? byCode : locations.filter((l) => looseKey(l.name) === key);
    if (found.length === 1) return found[0];
    return found.length === 0
      ? issue('location', 'not_found', `La bodega «${value}» no existe en esta tienda`)
      : issue('location', 'ambiguous', `Hay varias bodegas que se llaman «${value}»; usa el código de la bodega`);
  }

  private resolve(row: Pick<ImportStagingRow, 'id' | 'data'>, catalog: Catalog): Resolution {
    const issues: ImportRowIssue[] = [];
    const sku = text(row.data.sku);
    const serial = text(row.data.serial_number);
    const rawWarranty = text(row.data.warranty_expiry);
    const warranty = rawWarranty ? calendarDay(rawWarranty) : null;

    if (!serial) issues.push(issue('serial_number', 'required', 'El serial es obligatorio'));
    else if (serial.length > SERIAL_MAX_LENGTH) {
      issues.push(issue('serial_number', 'too_long', `El serial tiene más de ${SERIAL_MAX_LENGTH} caracteres`));
    }
    if (rawWarranty && !warranty) issues.push(issue('warranty_expiry', 'invalid', 'La fecha de la garantía no es válida'));

    let product: ProductRef | undefined;
    if (!sku) issues.push(issue('sku', 'required', 'El SKU es obligatorio'));
    else {
      const all = catalog.products.get(skuKey(sku)) ?? [];
      const exact = all.filter((p) => p.exact === sku);
      const matches = exact.length > 0 ? exact : all;
      if (matches.length === 0) {
        issues.push(issue('sku', 'not_found', `No hay un producto ni una variante con el SKU «${sku}» en la tienda`));
      } else if (matches.length > 1) {
        issues.push(issue('sku', 'ambiguous', `El SKU «${sku}» lo tienen varios productos o variantes de la tienda; deja un SKU único`));
      } else if (!matches[0].serialized) {
        issues.push(issue('sku', 'not_serialized', `El producto «${sku}» no maneja seriales; actívalo en la ficha del producto`));
      } else product = matches[0];
    }
    const location = this.resolveLocation(text(row.data.location), catalog.locations);
    if ('code' in location && 'severity' in location) issues.push(location);
    if (issues.length > 0 || !product) return { ok: false, issues };
    return {
      ok: true,
      value: {
        row_id: row.id,
        sku,
        product_id: product.product_id,
        variant_id: product.variant_id,
        location_id: (location as LocationRef).id,
        serial,
        warranty,
      },
    };
  }

  /**
   * Of `serials` (as the person wrote them), the ones that cannot be created,
   * in lower case. The store's own are compared without capitals; the column
   * is unique in the whole platform, so an identical one of another tenant is
   * also taken. Only its own text comes back, and the message is the same in
   * both cases: nothing tells whose it is.
   */
  private async takenSerials(db: unknown, storeId: number, serials: readonly string[]): Promise<Set<string>> {
    if (serials.length === 0) return new Set();
    const [own, anywhere] = [
      await query<{ serial: string }>(
        db,
        importScopedSql`
          SELECT lower(n."serial_number") AS serial
          FROM "inventory_serial_numbers" n JOIN "products" p ON p."id" = n."product_id"
          WHERE ${tenantSql({ store_id: storeId }, 'p')} AND lower(n."serial_number") = ANY(${serials.map(lower)}::text[])`,
      ),
      await (db as Pick<Prisma.TransactionClient, 'inventory_serial_numbers'>).inventory_serial_numbers.findMany({
        where: { serial_number: { in: [...serials] } },
        select: { serial_number: true },
      }),
    ];
    return new Set([...own.map((r) => r.serial), ...anywhere.map((r) => lower(r.serial_number))]);
  }

  /** Units on hand and serials in stock of each group, as the writer counts them. */
  private async stockOf(db: unknown, storeId: number, rows: readonly SerialRow[]): Promise<Map<string, { units: number; serials: number }>> {
    const groups = new Map(rows.map((row) => [groupOf(row), row]));
    const out = new Map([...groups.keys()].map((key) => [key, { units: 0, serials: 0 }]));
    if (groups.size === 0) return out;
    const productIds = [...new Set(rows.map((row) => row.product_id))];
    const store = { store_id: storeId };
    const found = await query<{ product_id: number; variant_id: number | null; location_id: number; units: number; serials: number }>(
      db,
      importScopedSql`
        SELECT s."product_id", s."product_variant_id" AS variant_id, s."location_id",
          s."quantity_on_hand"::float8 AS units, 0 AS serials
        FROM "stock_levels" s JOIN "products" p ON p."id" = s."product_id"
        WHERE ${tenantSql(store, 'p')} AND s."product_id" = ANY(${productIds}::int[])
        UNION ALL
        SELECT n."product_id", n."product_variant_id", n."location_id", 0, COUNT(*)::int
        FROM "inventory_serial_numbers" n JOIN "products" p ON p."id" = n."product_id"
        WHERE ${tenantSql(store, 'p')} AND n."product_id" = ANY(${productIds}::int[])
          AND n."status"::text = 'in_stock' AND n."location_id" IS NOT NULL
        GROUP BY 1, 2, 3`,
    );
    for (const row of found) {
      const entry = out.get(`${Number(row.product_id)}:${Number(row.variant_id ?? 0)}:${Number(row.location_id)}`);
      if (!entry) continue;
      entry.units += Number(row.units);
      entry.serials += Number(row.serials);
    }
    return out;
  }

  // ── Preview ───────────────────────────────────────────────────────────────

  /**
   * Rows of the table with the product of `rows` that are not in `rows`: the
   * parity counts all of them. Rows left out (excluded, repeated) do not count.
   */
  private async siblingsOf(
    rows: readonly Pick<ImportStagingRow, 'id' | 'data'>[],
    scope: ImportValidateScope,
    storeId: number,
  ): Promise<Pick<ImportStagingRow, 'id' | 'data'>[]> {
    const skus = [...new Set(rows.map((row) => skuKey(text(row.data.sku))).filter(Boolean))];
    // A table that is not in the database has no other rows.
    if (skus.length === 0 || !/^\d+$/.test(String(scope.table_id ?? ''))) return [];
    const known = new Set(rows.map((row) => row.id));
    const found = await query<{ id: string; sku: string | null; location: string | null; serial_number: string | null; warranty_expiry: string | null }>(
      this.prisma.withoutScope(),
      importScopedSql`
        SELECT r."id"::text AS id, r."data"->>'sku' AS sku, r."data"->>'location' AS location,
          r."data"->>'serial_number' AS serial_number, r."data"->>'warranty_expiry' AS warranty_expiry
        FROM "import_staging_rows" r
        WHERE r."table_id" = ${BigInt(scope.table_id as string)} AND ${tenantSql({ store_id: storeId }, 'r')}
          AND r."excluded" = false AND r."action" <> 'skip'
          AND lower(btrim(regexp_replace(r."data"->>'sku', '\\s+', ' ', 'g'))) = ANY(${skus}::text[])
        ORDER BY r."id"`,
    );
    return found.flatMap(({ id, ...data }) => (known.has(Number(id)) ? [] : [{ id: Number(id), data }]));
  }

  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const storeId = this.requestStoreId();
    const subset = stagingRows.filter((row) => row.status !== 'excluded');
    if (subset.length === 0) return [];
    const db = this.prisma.withoutScope();
    const live = subset.filter((row) => row.action !== 'skip');
    const siblings = await this.siblingsOf(live, scope, storeId);
    const catalog = await this.loadCatalog(db, storeId, live.map((row) => text(row.data.sku)));

    const issues = new Map<number, ImportRowIssue[]>();
    const resolved: SerialRow[] = [];
    for (const row of [...live, ...siblings].sort((a, b) => a.id - b.id)) {
      const resolution = this.resolve(row, catalog);
      if (resolution.ok) resolved.push(resolution.value);
      else issues.set(row.id, resolution.issues);
    }
    const taken = await this.takenSerials(db, storeId, resolved.map((row) => row.serial));
    const seen = new Set<string>();
    const writable: SerialRow[] = [];
    for (const row of resolved) {
      const key = lower(row.serial);
      if (taken.has(key)) issues.set(row.row_id, [issue('serial_number', 'serial_exists', TAKEN)]);
      else if (seen.has(key)) issues.set(row.row_id, [issue('serial_number', 'duplicate_in_file', REPEATED)]);
      else {
        seen.add(key);
        writable.push(row);
      }
    }
    const stock = await this.stockOf(db, storeId, writable);
    for (const [key, group] of groupRows(writable)) {
      const { units, serials } = stock.get(key) ?? { units: 0, serials: 0 };
      if (serials + group.length <= units) continue;
      for (const row of group) issues.set(row.row_id, [parityIssue(serials + group.length, units)]);
    }
    return subset.map((row): ImportRowValidation => {
      if (row.action === 'skip') return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      const own = issues.get(row.id) ?? [];
      return { row_id: row.id, status: own.length ? 'error' : 'valid', action: own.length ? 'error' : 'create', existing_id: null, issues: own };
    });
  }

  // ── Hooks of the repeated rows (§13.4, §18.4) ─────────────────────────────
  // A serial already registered is an error of its row (`validateRows`), as in
  // the writer, never «Ya existe». The hooks are here because the runner only
  // recognises an interrupted page through them.

  readonly derivedFields: readonly string[] = [];

  deriveKeys(data: Record<string, unknown>): { data: Record<string, unknown> } {
    return { data };
  }

  findExisting(): Promise<ImportExistingVerdicts> {
    return Promise.resolve(new Map());
  }

  recheckExisting(): Promise<ImportExistingVerdicts> {
    return Promise.resolve(new Map());
  }

  /** The rows of the same products: the parity of one depends on the others. */
  async rowsTogether(stagingRows: ImportMatchRow[], scope: ImportValidateScope): Promise<number[]> {
    return (await this.siblingsOf(stagingRows, scope, this.requestStoreId())).map((row) => row.id);
  }

  describeExisting(): Promise<Map<number, never>> {
    return Promise.resolve(new Map<number, never>());
  }

  // ── Load ──────────────────────────────────────────────────────────────────

  /**
   * One group per product and warehouse, in parts of at most
   * {@link SERIALS_PER_CALL} rows. A part carries the group in its key, so
   * {@link applyPage} judges the parity over the whole group. A row that will
   * not be loaded goes alone: it never drags the others.
   */
  async previewTree(stagingRows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const loadable = stagingRows.filter((row) => row.action !== 'skip' && (row.status === 'valid' || row.status === 'warning'));
    const catalog = await this.loadCatalog(this.prisma.withoutScope(), this.requestStoreId(), loadable.map((row) => text(row.data.sku)));
    const groups: RowGroup[] = [];
    const resolved: SerialRow[] = [];
    const together = new Set<number>();
    for (const row of loadable) {
      const resolution = this.resolve(row, catalog);
      if (!resolution.ok) continue;
      resolved.push(resolution.value);
      together.add(row.id);
    }
    for (const [key, rows] of groupRows(resolved.sort((a, b) => a.row_id - b.row_id))) {
      for (let i = 0; i < rows.length; i += SERIALS_PER_CALL) {
        const part = rows.slice(i, i + SERIALS_PER_CALL);
        groups.push({
          head_row_id: part[0].row_id,
          group_key: `${GROUP_PREFIX}${key}:${i / SERIALS_PER_CALL}`,
          row_ids: part.map((row) => row.row_id),
        });
      }
    }
    for (const row of stagingRows) {
      if (!together.has(row.id)) groups.push({ head_row_id: row.id, group_key: row.row_ref, row_ids: [row.id] });
    }
    return groups;
  }

  /**
   * Other parts of the groups of a page: rows still to load after it, and
   * groups an earlier part already failed by parity (none of its serials is
   * created, even if what is left would fit).
   */
  private async otherParts(
    stagingRows: readonly ImportStagingRow[],
    ctx: ApplyCtx,
  ): Promise<{ pending: Map<string, number>; failed: Set<string> }> {
    const own = stagingRows.flatMap((row) => (row.group_key?.startsWith(GROUP_PREFIX) ? [row] : []));
    const out = { pending: new Map<string, number>(), failed: new Set<string>() };
    if (own.length === 0) return out;
    const keyOf = (groupKey: string) => groupKey.slice(GROUP_PREFIX.length).replace(/:\d+$/, '');
    const last = own.reduce((max, row) => Math.max(max, row.id), 0);
    const found = await query<{ group: string; pending: number; failed: number }>(
      ctx.tx,
      importScopedSql`
        SELECT regexp_replace(substr(r."group_key", ${GROUP_PREFIX.length + 1}::int), ':[0-9]+$', '') AS "group",
          (COUNT(*) FILTER (WHERE r."id" > ${last} AND r."status" IN ('valid', 'warning') AND r."action" <> 'skip'))::int AS pending,
          (COUNT(*) FILTER (WHERE r."status" = 'error' AND r."errors" @> ${JSON.stringify([{ code: SERIAL_PARITY_CODE, stage: 'apply' }])}::jsonb))::int AS failed
        FROM "import_staging_rows" r
        WHERE r."table_id" = ${BigInt(own[0].table_id)} AND r."run_id" = ${ctx.snapshot.run_id}
          AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'r')}
          AND r."excluded" = false AND r."group_key" LIKE ${`${GROUP_PREFIX}%`}
        GROUP BY 1`,
    );
    const mine = new Set(own.map((row) => keyOf(row.group_key as string)));
    for (const row of found) {
      if (!mine.has(row.group)) continue;
      out.pending.set(row.group, Number(row.pending));
      if (Number(row.failed) > 0) out.failed.add(row.group);
    }
    return out;
  }

  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    // The writer reads the store from the request context: it must be the run's.
    const storeId = this.requestStoreId();
    if (storeId !== ctx.snapshot.store_id) {
      throw new Error(`serial numbers import: request context store ${storeId} is not the run store ${ctx.snapshot.store_id}`);
    }
    const results = new Map<number, ImportApplyRowResult>();
    const fail = (rowId: number, { code, message, field }: Pick<ImportRowIssue, 'code' | 'message' | 'field'>): void => {
      results.set(rowId, { row_id: BigInt(rowId), status: 'error', error: { code, message, ...(field ? { field } : {}) } });
    };
    const live: ImportStagingRow[] = [];
    for (const row of stagingRows) {
      if (row.action === 'skip' || row.status === 'excluded') results.set(row.id, { row_id: BigInt(row.id), status: 'skipped' });
      else if (row.action === 'error' || row.status === 'error') {
        fail(row.id, (row.issues ?? []).find((i) => i.severity === 'error') ?? { code: 'invalid_row', message: 'La fila tiene errores; corrígela en Revisar' });
      } else live.push(row);
    }

    const catalog = await this.loadCatalog(ctx.tx, storeId, live.map((row) => text(row.data.sku)));
    const resolved: SerialRow[] = [];
    for (const row of live) {
      const resolution = this.resolve(row, catalog);
      if (resolution.ok) resolved.push(resolution.value);
      else fail(row.id, resolution.issues[0]);
    }
    const writable = await this.withoutTaken(resolved, ctx, fail);

    const stock = await this.stockOf(ctx.tx, storeId, writable);
    const others = await this.otherParts(live, ctx);
    const refs = new Map(stagingRows.map((row) => [row.id, row.row_ref]));
    for (const [key, group] of groupRows(writable)) {
      const { units, serials } = stock.get(key) ?? { units: 0, serials: 0 };
      const total = serials + group.length + (others.pending.get(key) ?? 0);
      if (total > units || others.failed.has(key)) {
        for (const row of group) fail(row.row_id, parityIssue(Math.max(total, units + 1), units));
        continue;
      }
      for (let i = 0; i < group.length; i += SERIALS_PER_CALL) {
        const created = await this.write(group.slice(i, i + SERIALS_PER_CALL), ctx, fail);
        for (const [rowId, entity_id] of created) {
          // Each serial is undone on its own: the group only existed to judge the parity.
          results.set(rowId, { row_id: BigInt(rowId), status: 'created', entity_id, group_key: refs.get(rowId) });
        }
      }
    }
    return stagingRows.flatMap((row) => results.get(row.id) ?? []);
  }

  /** `rows` whose serial is free; the others get their error. */
  private async withoutTaken(
    rows: readonly SerialRow[],
    ctx: ApplyCtx,
    fail: (rowId: number, error: Pick<ImportRowIssue, 'code' | 'message' | 'field'>) => void,
  ): Promise<SerialRow[]> {
    const taken = await this.takenSerials(ctx.tx, ctx.snapshot.store_id, rows.map((row) => row.serial));
    const seen = new Set<string>();
    return rows.filter((row) => {
      const key = lower(row.serial);
      if (taken.has(key)) fail(row.row_id, issue('serial_number', 'serial_exists', TAKEN));
      else if (seen.has(key)) fail(row.row_id, issue('serial_number', 'duplicate_in_file', REPEATED));
      else return !!seen.add(key);
      return false;
    });
  }

  /**
   * One call of the writer; returns row → serial id of what is REALLY stored.
   *
   * A serial somebody registered between the check and the call makes the
   * writer catch its P2002, but Postgres has already aborted that transaction:
   * the next insert fails, or the commit becomes a rollback while the writer
   * still answers «created». So nothing of the answer is trusted until it is
   * read back, and the rest of the rows is written again without the repeated
   * one.
   */
  private async write(
    rows: readonly SerialRow[],
    ctx: ApplyCtx,
    fail: (rowId: number, error: Pick<ImportRowIssue, 'code' | 'message' | 'field'>) => void,
  ): Promise<Map<number, number>> {
    let pending = [...rows];
    while (pending.length > 0) {
      const [first] = pending;
      let aborted = false;
      try {
        const { failed } = await this.writer.bulkBackfill({
          product_id: first.product_id,
          ...(first.variant_id === null ? {} : { product_variant_id: first.variant_id }),
          location_id: first.location_id,
          items: pending.map((row) => ({ serial_number: row.serial, ...(row.warranty ? { warranty_expiry: row.warranty } : {}) })),
        });
        aborted = failed.length > 0;
      } catch (error) {
        if (isAbortedTransaction(error)) aborted = true;
        else {
          const rejection = writerRejection(error);
          if (!rejection) throw error;
          for (const row of pending) fail(row.row_id, { ...rejection, field: 'serial_number' });
          return new Map();
        }
      }
      if (!aborted) {
        const stored = await this.storedSerials(ctx.tx, ctx.snapshot.store_id, pending);
        for (const row of pending) {
          if (!stored.has(row.row_id)) fail(row.row_id, issue('serial_number', 'not_written', 'El serial no quedó guardado; vuelve a cargar esta fila'));
        }
        return stored;
      }
      const free = await this.withoutTaken(pending, ctx, fail);
      if (free.length === pending.length) throw new Error('serial numbers import: the writer rolled back without a repeated serial');
      this.logger.warn(`run=${ctx.run_public_id}: ${pending.length - free.length} serial(s) registered by someone else during the load`);
      pending = free;
    }
    return new Map();
  }

  /**
   * Row → id of the serial stored with exactly its text, product and
   * warehouse: in stock, or in any state with `anyState`.
   */
  private async storedSerials(db: unknown, storeId: number, rows: readonly SerialRow[], anyState = false): Promise<Map<number, number>> {
    if (rows.length === 0) return new Map();
    const found = await query<{ id: number; serial: string; product_id: number; variant_id: number | null; location_id: number | null }>(
      db,
      importScopedSql`
        SELECT n."id", n."serial_number" AS serial, n."product_id", n."product_variant_id" AS variant_id, n."location_id"
        FROM "inventory_serial_numbers" n JOIN "products" p ON p."id" = n."product_id"
        WHERE ${tenantSql({ store_id: storeId }, 'p')} AND (${anyState} OR n."status"::text = 'in_stock')
          AND n."serial_number" = ANY(${rows.map((row) => row.serial)}::text[])`,
    );
    const bySerial = new Map(found.map((r) => [r.serial, r]));
    const out = new Map<number, number>();
    for (const row of rows) {
      const record = bySerial.get(row.serial);
      if (!record || record.location_id === null) continue;
      const { product_id, variant_id, location_id } = record;
      if (groupOf({ product_id, variant_id, location_id }) === groupOf(row)) out.set(row.row_id, Number(record.id));
    }
    return out;
  }

  /**
   * §13.4: the writer commits each call whole, so a serial with the text,
   * product and warehouse of the row that the page created is that row's,
   * also when it was sold before «Continuar».
   * Without one the row was not written: it goes to the writer like any other.
   */
  async adoptCreated({ unmatched, createdByPage }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const storeId = ctx.snapshot.store_id;
    const catalog = await this.loadCatalog(ctx.tx, storeId, unmatched.map((row) => text(row.data.sku)));
    const resolved = unmatched.flatMap((row) => {
      const resolution = this.resolve(row, catalog);
      return resolution.ok ? [resolution.value] : [];
    });
    const stored = await this.storedSerials(ctx.tx, storeId, resolved, true);
    const created = await createdByPage(this.key, [...stored.values()]);
    const refs = new Map(unmatched.map((row) => [row.id, row.row_ref]));
    const out: AdoptedRows = new Map();
    for (const [rowId, entity_id] of stored) {
      if (!created.has(entity_id)) continue;
      const result: ImportApplyRowResult = { row_id: BigInt(rowId), status: 'created', entity_id, group_key: refs.get(rowId) };
      out.set(rowId, result);
    }
    return out;
  }

  /** The target only creates. */
  snapshotBefore(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  private async readTracked(ids: number[], ctx: ApplyCtx): Promise<Record<number, object>> {
    if (ids.length === 0) return {};
    const select = Object.fromEntries(['id', ...SERIAL_NUMBERS_TRACKED_COLUMNS].map((column) => [column, true]));
    const found = await ctx.tx.inventory_serial_numbers.findMany({
      where: { id: { in: [...new Set(ids)] }, products: { store_id: ctx.snapshot.store_id } },
      select: select as Prisma.inventory_serial_numbersSelect,
    });
    return Object.fromEntries(found.map(({ id, ...values }) => [id as number, values]));
  }

  // ── Undo (§9.3, §9.4) ─────────────────────────────────────────────────────

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(items: ImportRunItem[], ctx: RevertCtx): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const probe = await PosteriorActivityProbe.open(items, ctx);
    const unknown = (list: readonly ImportRunItem[]) => list.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    if (!probe) return { probe, blocks: unknown(items) };
    const own = probe.probed(items).filter((item) => item.entity === this.key && item.action === 'created');
    return {
      probe,
      blocks: mergeLaterActivity(
        probe.outOfRun(items),
        unknown(items.filter((item) => item.entity !== this.key || item.action !== 'created')),
        probe.windowExpired(items),
        await probe.notFound(own, SERIAL_NUMBERS_ENTITY_TABLE),
        await probe.serials(own),
        await this.used(own, probe.run.store_id, ctx),
        await probe.changedAfterImport(own, SERIAL_NUMBERS_ENTITY_TABLE),
      ),
    };
  }

  /** Serials in a document (sale, invoice, dispatch note, return) or moved to another warehouse. */
  private async used(items: readonly ImportRunItem[], storeId: number, ctx: RevertCtx): Promise<LaterActivity[]> {
    const ids = items.flatMap((item) => (item.entity_id === null ? [] : [item.entity_id]));
    if (ids.length === 0) return [];
    const found = await query<{ id: number; location_id: number | null; document_id: number | null }>(
      ctx.tx,
      importScopedSql`
        SELECT n."id", n."location_id",
          (SELECT MIN(d."id") FROM "sales_document_serials" d WHERE d."serial_number_id" = n."id") AS document_id
        FROM "inventory_serial_numbers" n JOIN "products" p ON p."id" = n."product_id"
        WHERE n."id" = ANY(${ids}::int[]) AND ${tenantSql({ store_id: storeId }, 'p')}`,
    );
    const byId = new Map(found.map((row) => [Number(row.id), row]));
    return items.flatMap((item): LaterActivity[] => {
      const row = byId.get(item.entity_id as number);
      if (!row) return [];
      if (row.document_id !== null) {
        return [{ item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'sales_document_serials', ref_id: Number(row.document_id) } }];
      }
      const loadedAt = item.after?.location_id;
      const moved = loadedAt !== undefined && loadedAt !== null && Number(loadedAt) !== Number(row.location_id ?? 0);
      return moved ? [{ item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'inventory_serial_numbers', ref_id: Number(row.id) } }] : [];
    });
  }

  /** The warehouse of each serial: one that stays only keeps its own (§9.3, u6-07). */
  async revertReferences(items: ImportRunItem[], { tx }: Pick<RevertCtx, 'tx'>): Promise<RevertItemReference[]> {
    const ids = items.flatMap((item) => (item.entity_id === null ? [] : [item.entity_id]));
    if (ids.length === 0) return [];
    const found = await tx.inventory_serial_numbers.findMany({
      where: { id: { in: ids }, location_id: { not: null }, products: { store_id: items[0].store_id } },
      select: { id: true, location_id: true },
    });
    const placeOf = new Map(found.map((serial) => [serial.id, serial.location_id as number]));
    return items.flatMap((item) => {
      const entity_id = placeOf.get(item.entity_id as number);
      return entity_id === undefined ? [] : [{ item_id: item.id, entity: 'locations', entity_id }];
    });
  }

  /**
   * Deletes each free serial inside `ctx.tx`, with the same conditions as the
   * screen (`deleteSerial`): in stock and in no document. That writer has no
   * `tx`, and the undo must commit with its item.
   */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((block) => [block.item_id, block]));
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
        outcomes.push(blockedOutcome(item, block?.reason ?? 'not_found', block?.ref));
        continue;
      }
      const { count } = await ctx.tx.inventory_serial_numbers.deleteMany({
        where: {
          id: item.entity_id as number,
          status: 'in_stock',
          products: { store_id: probe.run.store_id },
          sales_document_serials: { none: {} },
        },
      });
      outcomes.push(
        count > 0
          ? { item_id: item.id, status: 'reverted', message_key: SERIAL_NUMBERS_REVERT_MESSAGE_KEYS.removed }
          : blockedOutcome(item, 'used_downstream', { ref_table: 'inventory_serial_numbers', ref_id: item.entity_id as number }),
      );
    }
    return outcomes;
  }
}

function groupRows(rows: readonly SerialRow[]): Map<string, SerialRow[]> {
  const groups = new Map<string, SerialRow[]>();
  for (const row of rows) {
    const group = groups.get(groupOf(row));
    if (group) group.push(row);
    else groups.set(groupOf(row), [row]);
  }
  return groups;
}
