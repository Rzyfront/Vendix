import { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { CreateLocationDto } from '../../../inventory/locations/dto/create-location.dto';
import type { LocationsService } from '../../../inventory/locations/locations.service';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { changeOf, conflictVerdict, derivedIssue, nameKey, textKey } from '../../match/import-existing.core';
import { loadReadScope, requestReadScope, type ExistingRawClient, type ExistingReadScope } from '../../match/import-existing.reader';
import {
  IMPORT_EXISTING_CODES,
  type ImportExistingDetail,
  type ImportExistingHooks,
  type ImportExistingVerdict,
  type ImportExistingVerdicts,
  type ImportMatchRow,
  type ImportTogetherScope,
} from '../../match/import-existing.types';
import {
  PosteriorActivityProbe,
  mergeLaterActivity,
  type ProbeDependent,
  type ProbeEntityTable,
} from '../../revert/posterior-activity.probe';
import { contextStoreId, isEmptyValue, rowError } from '../import-adapter.helpers';
import { hasIncompleteAddress, incompleteAddressIssue, type AddressCells } from '../party/party-existing-address';
import { LOCATIONS_IMPORT_FIELDS, locationCodeOf, locationTypeOf } from './locations.fields';
import { undoneLocationSql } from './run-locations';

/** Columns of `inventory_locations` kept in `after` / `after_hash`. */
export const LOCATIONS_TRACKED_COLUMNS = ['name', 'code', 'type', 'is_active', 'address_id'] as const;

export const LOCATIONS_REVERT_MESSAGE_KEY = 'imports.revert.locations.deactivated';

const ENTITY_TABLE: ProbeEntityTable = { table: 'inventory_locations', tenant: 'store_id' };

const SAVEPOINT = 'import_location';

const ADDRESS: AddressCells = {
  line: 'address_line1',
  city: 'city',
  labels: {
    address_line1: 'la dirección',
    address_line2: 'el complemento',
    city: 'la ciudad',
    state_province: 'el departamento',
    postal_code: 'el código postal',
    country_code: 'el país',
  },
  code: 'incomplete_address',
};

/**
 * A warehouse an undo turned off and a later import brought back: what the
 * first import wrote in it was given back by that undo, so it is no reason to
 * keep the warehouse now. Only what an import writes: a till or a kitchen
 * screen may be older than the undo and assigned after it.
 */
const sinceLastUndo = (column: string): string =>
  `NOT EXISTS (SELECT 1 FROM "import_run_items" gone
    WHERE gone."entity" = 'locations' AND gone."entity_id" = d."${column}" AND gone."action" = 'created'
      AND gone."revert_status" = 'reverted' AND gone."reverted_at" > (d."created_at" AT TIME ZONE 'UTC'))`;

const dependent = (
  table: string,
  column: string,
  tenant: ProbeDependent['tenant'],
  extra: Omit<Partial<ProbeDependent>, 'table' | 'column' | 'tenant'> = {},
): ProbeDependent => ({
  ...extra,
  table,
  column,
  tenant,
  ...(extra.source_module_column || extra.own_items
    ? { where: [extra.where, sinceLastUndo(column)].filter(Boolean).join(' AND ') }
    : {}),
});

/**
 * What makes a warehouse «already used» (§9.3). Every table that points to one
 * is here or explained:
 * - `inventory_adjustments`, `inventory_cost_layers` and
 *   `inventory_valuation_snapshots` never come without a movement;
 * - `stock_levels` is read when the warehouse is turned off: before, the stock
 *   of this same import is still there;
 * - `stores.default_location_id` is `is_default`'s twin, read with it.
 */
export const LOCATION_DEPENDENTS: readonly ProbeDependent[] = [
  dependent('inventory_movements', 'to_location_id', 'organization_id', { source_module_column: 'source_module' }),
  dependent('inventory_movements', 'from_location_id', 'organization_id', { source_module_column: 'source_module' }),
  dependent('inventory_serial_numbers', 'location_id', 'none', { own_items: { entity: 'serial_numbers', column: 'id' } }),
  dependent('inventory_batches', 'location_id', 'none', { own_items: { entity: 'inventory_batches', column: 'id' } }),
  dependent('purchase_orders', 'location_id', 'organization_id', { own_items: { entity: 'purchase_orders', column: 'id' } }),
  // The units of a layaway plan of this import are counted by the plan, below.
  dependent('stock_reservations', 'location_id', 'organization_id', {
    where: `d."status"::text = 'active' AND d."reserved_for_type"::text <> 'layaway'`,
  }),
  dependent('layaway_items', 'location_id', 'none', {
    ref_column: 'layaway_plan_id',
    own_items: { entity: 'layaway_opening', column: 'layaway_plan_id' },
  }),
  dependent('stock_transfers', 'from_location_id', 'organization_id'),
  dependent('stock_transfers', 'to_location_id', 'organization_id'),
  dependent('refund_items', 'location_id', 'none'),
  dependent('order_return_decisions', 'location_id', 'store_id'),
  dependent('dispatch_notes', 'from_location_id', 'store_id'),
  dependent('dispatch_notes', 'to_location_id', 'store_id'),
  dependent('dispatch_notes', 'dispatch_location_id', 'store_id'),
  dependent('dispatch_note_items', 'location_id', 'none'),
  dependent('dispatch_routes', 'origin_location_id', 'store_id'),
  dependent('cash_registers', 'location_id', 'store_id'),
  dependent('kds', 'location_id', 'store_id'),
  dependent('production_orders', 'location_id', 'store_id'),
  dependent('manufacturing_plants', 'input_location_id', 'store_id'),
  dependent('manufacturing_plants', 'output_location_id', 'store_id'),
  dependent('manufacturing_settings', 'default_input_location_id', 'store_id'),
  dependent('manufacturing_settings', 'default_output_location_id', 'store_id'),
  // An approval already answered holds nothing.
  dependent('workflow_instances', 'location_id', 'store_id', { where: `d."status"::text = 'active'` }),
];

interface StoredLocation {
  id: number;
  name: string;
  code: string;
  is_active: boolean;
  /** Turned off by the undo of an import, not by a person (`already_reverted`: the undo found it off). */
  undone: boolean;
  /** Written by the run that is loading. */
  by_run: boolean;
}

const text = (value: unknown): string | null => (isEmptyValue(value) ? null : String(value).trim());

const inactiveError = (by: 'code' | 'name', { name, code }: StoredLocation): ImportExistingVerdict => ({
  kind: 'error',
  issue: rowError(
    by,
    'inactive_in_store',
    by === 'code'
      ? `La bodega con el código «${code}» está inactiva. Actívala en Inventario → Bodegas o escribe otro código`
      : `Ya tienes la bodega «${name}» (${code}), pero está inactiva. Actívala en Inventario → Bodegas o escribe otro nombre`,
  ),
});

/** A code that another connection took between the check and the write. */
const isTakenCode = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === 'P2002';

/**
 * Warehouses of a store (odd/tasks/importador-universal.md §18.3; unit u6-07).
 *
 * Como dueño de una tienda, quiero subir la lista de mis bodegas y que el
 * inventario del mismo archivo entre en la suya, para no crearlas a mano una
 * por una antes de importar.
 *
 * - One row = one warehouse, written with `LocationsService.create` inside
 *   the transaction of the page. It never touches the default warehouse nor
 *   makes a central one: the writer gets neither flag.
 * - A warehouse with the code or the name of an active one of the store is
 *   linked («Ya existe»): nothing is created and the store's stays as it is.
 *   One an earlier undo turned off is brought back; one a person turned off
 *   is an error of its row, because nobody else should turn it on.
 * - Undo (D2): it is turned off while it has no stock and nobody else used
 *   it; the default warehouse is never turned off.
 */
export class LocationsImportTarget implements ImportTargetHandler, ImportExistingHooks {
  readonly key = 'locations' as const;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = LOCATIONS_IMPORT_FIELDS;
  readonly relations = [] as const;
  readonly dependsOn = [] as const;
  readonly matchKeys = [['code']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.locations.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.locations.revert as readonly string[];
  readonly atomicity = 'page' as const;
  readonly undo = 'exact' as const;
  readonly derivedFields: readonly string[] = ['code'];

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly locations: Pick<LocationsService, 'create'>,
  ) {}

  impact(): 'low' {
    return 'low';
  }

  private db(): ExistingRawClient {
    return this.prisma.withoutScope() as unknown as ExistingRawClient;
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  /** A warehouse without a code takes it from its name. */
  deriveKeys(data: Record<string, unknown>): { data: Record<string, unknown>; issue?: ImportRowIssue } {
    if (!isEmptyValue(data.code)) return { data };
    const code = locationCodeOf(data.name);
    if (!code) return { data };
    return { data: { ...data, code }, issue: derivedIssue('code', `La fila no trae código: se usará «${code}». Puedes cambiarlo.`) };
  }

  /** What the writer needs of a row, or what keeps it out. */
  private read(raw: Record<string, unknown> | null | undefined): { dto: CreateLocationDto | null; issues: ImportRowIssue[] } {
    const { data } = this.deriveKeys(raw ?? {});
    const issues: ImportRowIssue[] = [];
    const name = text(data.name);
    const code = text(data.code);
    if (!name) issues.push(rowError('name', 'required', 'Falta el nombre de la bodega'));
    if (!code) issues.push(rowError('code', 'required', 'Falta el código de la bodega'));
    for (const { key, label, max_length } of this.fields) {
      if (max_length && (text(data[key])?.length ?? 0) > max_length) {
        issues.push(rowError(key, 'too_long', `«${label}» admite hasta ${max_length} caracteres`));
      }
    }
    const country = text(data.country_code);
    const colombia = !country || nameKey(country) === 'colombia';
    if (!colombia && !/^[a-z]{2,3}$/i.test(country)) {
      issues.push(rowError('country_code', 'invalid', `No reconocemos el país «${country}»; escribe su código, por ejemplo COL o MEX`));
    }
    if (issues.length > 0 || !name || !code) return { dto: null, issues };

    const typeCell = text(data.type);
    const type = typeCell ? locationTypeOf(typeCell) : undefined;
    if (typeCell && !type) {
      issues.push({
        field: 'type',
        code: 'unknown_type',
        message: `No conocemos el tipo «${typeCell}»: se crea como bodega. Los tipos son bodega, tienda, producción, recepción, despacho, cuarentena y averías.`,
        severity: 'warning',
      });
    }
    const partial = hasIncompleteAddress(data, ADDRESS);
    if (partial) issues.push(incompleteAddressIssue(data, ADDRESS));
    const line = text(data.address_line1);
    const city = text(data.city);
    const address =
      !partial && line && city
        ? {
            address_line_1: line,
            address_line_2: text(data.address_line2) ?? undefined,
            city,
            state: text(data.state_province) ?? undefined,
            postal_code: text(data.postal_code) ?? undefined,
            country: colombia ? undefined : country.toUpperCase(),
          }
        : undefined;
    return { dto: { name, code, type: type ?? 'warehouse', ...(address ? { address } : {}) } as CreateLocationDto, issues };
  }

  /** Every warehouse of the store, turned off ones too; a store has a handful. */
  private async stored(db: ExistingRawClient, scope: ExistingReadScope): Promise<StoredLocation[]> {
    const store = { store_id: scope.store_id };
    const found = await importScopedQueryRaw<StoredLocation[]>(
      db,
      importScopedSql`
        SELECT l."id", l."name", l."code", l."is_active",
          ${undoneLocationSql(scope.store_id, 'l')} AS undone,
          EXISTS (SELECT 1 FROM "import_run_items" own
            WHERE own."run_id" = ${scope.ignore_run_id ?? 0} AND ${tenantSql(store, 'own')}
              AND own."entity" = ${this.key} AND own."entity_id" = l."id" AND own."action" = 'created') AS by_run
        FROM "inventory_locations" l
        WHERE ${tenantSql(store, 'l')}
        ORDER BY l."id"`,
    );
    return found.map((row) => ({ ...row, id: Number(row.id) }));
  }

  // ── Repeated rows (§18.4.1) ───────────────────────────────────────────────

  findExisting(rows: ImportMatchRow[]): Promise<ImportExistingVerdicts> {
    return this.compare(this.db(), requestReadScope(this.key), rows);
  }

  recheckExisting(rows: ImportMatchRow[], ctx: ApplyCtx): Promise<ImportExistingVerdicts> {
    return this.compare(ctx.tx as unknown as ExistingRawClient, loadReadScope(ctx), rows);
  }

  private async compare(db: ExistingRawClient, scope: ExistingReadScope, rows: ImportMatchRow[]): Promise<ImportExistingVerdicts> {
    const out: ImportExistingVerdicts = new Map();
    if (rows.length === 0) return out;
    const stored = (await this.stored(db, scope)).filter((location) => !location.by_run);
    for (const row of rows) {
      const verdict = this.verdict(row.data ?? {}, stored);
      if (verdict) out.set(row.id, verdict);
    }
    return out;
  }

  private verdict(raw: Record<string, unknown>, stored: readonly StoredLocation[]): ImportExistingVerdict | null {
    const { data } = this.deriveKeys(raw);
    const code = text(data.code);
    const name = text(data.name);
    const sameCode = stored.filter((l) => code !== null && textKey(l.code) === textKey(code));
    const byCode = sameCode.find((l) => l.is_active) ?? sameCode.find((l) => !l.undone) ?? sameCode[0];
    const sameName = stored.filter((l) => name !== null && nameKey(l.name) === nameKey(name));
    const homonyms = sameName.filter((l) => l.is_active);
    const byName = homonyms.find((l) => l.id === byCode?.id) ?? homonyms[0];
    const linked = (by: 'code' | 'name', location: StoredLocation, value: string): ImportExistingVerdict => ({
      kind: 'skip',
      matched_by: by,
      existing_id: location.id,
      issue: {
        field: by,
        code: IMPORT_EXISTING_CODES.existing,
        message: `Ya tienes esta bodega (${by === 'code' ? 'mismo código' : 'mismo nombre'} ${value}). No se crea otra: se usa la tuya y queda igual.`,
        severity: 'warning',
        match: { by, value },
      },
    });
    // The code the file did not bring says nothing the name does not say better.
    const derived = isEmptyValue(raw.code);
    if (byCode?.is_active && byName && byName.id !== byCode.id && !derived) {
      return conflictVerdict('name', `El código ${code} es de «${byCode.name}» y el nombre «${name}» es de otra bodega (${byName.code}). Corrige uno de los dos.`);
    }
    if (byCode?.is_active && !(derived && byName)) return linked('code', byCode, code as string);
    if (byName && (derived || !byCode || byCode.undone)) return linked('name', byName, name as string);
    if (byCode && !byCode.undone) return inactiveError('code', byCode);
    // The one an undo left off is brought back, also next to another one with its name.
    const off = byCode && sameName.includes(byCode) ? undefined : sameName.find((l) => !l.undone);
    return off ? inactiveError('name', off) : null;
  }

  /** Same name in the file: the verdict of one depends on the other. */
  async rowsTogether(rows: ImportMatchRow[], scope: ImportTogetherScope): Promise<number[]> {
    const names = new Set(rows.flatMap((row) => nameKey(row.data?.name) ?? []));
    const known = new Set(rows.map((row) => row.id));
    return (await this.fileRows(scope)).filter((row) => !known.has(row.id) && names.has(nameKey(row.name) ?? '')).map((row) => row.id);
  }

  async describeExisting(
    rows: { id: number; existing_id: number; data: Record<string, unknown> }[],
    ctx: ApplyCtx,
  ): Promise<Map<number, ImportExistingDetail>> {
    const out = new Map<number, ImportExistingDetail>();
    if (rows.length === 0) return out;
    const records = await ctx.tx.inventory_locations.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.existing_id))] }, store_id: ctx.snapshot.store_id },
      select: { id: true, name: true, code: true },
    });
    const byId = new Map(records.map((record) => [record.id, record]));
    for (const { id, existing_id, data } of rows) {
      const record = byId.get(existing_id);
      if (!record) continue;
      out.set(id, {
        label: `${record.name} (${record.code})`,
        changes: [...changeOf('name', record.name, data.name), ...changeOf('code', record.code, data.code)],
      });
    }
    return out;
  }

  // ── Validation ────────────────────────────────────────────────────────────

  /** Rows of the table that are going to be created, as stored. */
  private async fileRows(scope: ImportValidateScope): Promise<{ id: number; name: string | null; code: string | null }[]> {
    // A table that is not in the database has no other rows.
    if (!/^\d+$/.test(String(scope.table_id ?? ''))) return [];
    const { store_id } = requestReadScope(this.key);
    const found = await importScopedQueryRaw<{ id: bigint; name: string | null; code: string | null }[]>(
      this.db(),
      importScopedSql`
        SELECT r."id", r."data"->>'name' AS name, r."data"->>'code' AS code
        FROM "import_staging_rows" r
        WHERE r."table_id" = ${BigInt(scope.table_id)} AND ${tenantSql({ store_id }, 'r')}
          AND r."excluded" = false AND r."action" <> 'skip'
        ORDER BY r."id"`,
    );
    return found.map((row) => ({ ...row, id: Number(row.id) }));
  }

  async validateRows(stagingRows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const live = stagingRows.filter((row) => row.status !== 'excluded');
    if (live.length === 0) return [];
    const creating = live.filter((row) => row.action !== 'skip');
    const given = new Set(live.map((row) => row.id));
    const all = [
      ...creating.map((row) => ({ id: row.id, name: text(row.data?.name), code: text(row.data?.code) })),
      ...(await this.fileRows(scope)).filter((row) => !given.has(row.id)),
    ].sort((a, b) => a.id - b.id);
    const first = new Map<string, { id: number; code: string | null }>();
    for (const row of all) {
      const key = nameKey(row.name);
      if (key && !first.has(key)) first.set(key, { id: row.id, code: textKey(row.code) ?? textKey(locationCodeOf(row.name)) });
    }
    return live.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: row.existing_id ?? null, issues: [] };
      }
      const { dto, issues } = this.read(row.data);
      const same = dto ? first.get(nameKey(dto.name) ?? '') : undefined;
      // The same code twice is the card of the repeated rows.
      if (dto && same && same.id !== row.id && same.code !== textKey(dto.code)) {
        issues.push(rowError('name', 'duplicate_in_file', `«${dto.name}» está dos veces en el archivo con códigos distintos. Cambia el nombre o excluye una de las dos`));
      }
      const failed = issues.some((issue) => issue.severity === 'error');
      return {
        row_id: row.id,
        status: failed ? 'error' : issues.length > 0 ? 'warning' : 'valid',
        action: failed ? 'error' : 'create',
        existing_id: null,
        issues,
      };
    });
  }

  // ── Load ──────────────────────────────────────────────────────────────────

  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    const { store_id } = ctx.snapshot;
    // The writer takes the store from the request: never another one than the run's.
    if (contextStoreId() !== store_id) {
      throw new Error(`locations import: request context store ${contextStoreId()} is not the run store ${store_id}`);
    }
    const stored = await this.stored(ctx.tx as unknown as ExistingRawClient, loadReadScope(ctx));
    const results: ApplyRowResult[] = [];
    for (const row of stagingRows) {
      const row_id = BigInt(row.id);
      if (row.action === 'skip' || row.status === 'excluded') {
        results.push({ row_id, status: 'skipped' });
        continue;
      }
      const fail = ({ code, message, field }: Pick<ImportRowIssue, 'code' | 'message' | 'field'>) =>
        results.push({ row_id, status: 'error', error: { code, message, ...(field ? { field } : {}) } });
      const { dto, issues } = row.action === 'error' || row.status === 'error' ? { dto: null, issues: row.issues ?? [] } : this.read(row.data);
      if (!dto) {
        fail(issues.find((i) => i.severity === 'error') ?? { code: 'invalid_row', message: 'La fila tiene errores; corrígela en Revisar' });
        continue;
      }
      const verdict = this.verdict(dto as unknown as Record<string, unknown>, stored);
      if (verdict?.kind === 'error') {
        fail(verdict.issue);
        continue;
      }
      if (verdict?.kind === 'skip') {
        // The runner already set aside what others wrote: this one came from a row before.
        if (stored.some((l) => l.id === verdict.existing_id && l.by_run)) {
          fail({ code: 'duplicate_in_file', message: `La bodega «${dto.name}» está dos veces en el archivo`, field: verdict.matched_by });
        } else results.push({ row_id, status: 'skipped' });
        continue;
      }
      const undone = stored.filter((l) => !l.is_active && l.undone);
      const off = undone.find((l) => textKey(l.code) === textKey(dto.code)) ?? undone.find((l) => nameKey(l.name) === nameKey(dto.name));
      const id = await this.write(dto, off?.id ?? null, ctx);
      if (id === null) {
        fail({ code: 'code_taken', message: `Otra persona acaba de crear una bodega con el código «${dto.code}»; vuelve a revisar el archivo`, field: 'code' });
        continue;
      }
      if (off) Object.assign(off, { name: dto.name, code: dto.code, is_active: true, by_run: true });
      else stored.push({ id, name: dto.name, code: dto.code, is_active: true, undone: false, by_run: true });
      results.push({ row_id, status: 'created', entity_id: id });
    }
    return results;
  }

  /** Creates the warehouse, or turns on the one an undo left off; `null` when its code was taken meanwhile. */
  private async write(dto: CreateLocationDto, off: number | null, ctx: ApplyCtx): Promise<number | null> {
    const { tx } = ctx;
    await tx.$executeRawUnsafe(`SAVEPOINT ${SAVEPOINT}`);
    try {
      const id = off === null ? (await this.locations.create(dto, { tx })).id : await this.turnOn(off, dto, ctx);
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${SAVEPOINT}`);
      return id;
    } catch (error) {
      if (!isTakenCode(error)) throw error;
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      return null;
    }
  }

  private async turnOn(id: number, { name, code, type, address }: CreateLocationDto, { tx, snapshot }: ApplyCtx): Promise<number> {
    const { store_id, organization_id } = snapshot;
    const current = await tx.inventory_locations.findFirstOrThrow({ where: { id, store_id }, select: { addresses: true } });
    const values = address && {
      address_line1: address.address_line_1,
      address_line2: address.address_line_2 ?? null,
      city: address.city,
      state_province: address.state ?? null,
      postal_code: address.postal_code ?? null,
      country_code: address.country ?? 'COL',
    };
    const same = (Object.keys(values ?? {}) as (keyof NonNullable<typeof values>)[]).every(
      (key) => (current.addresses?.[key] ?? null) === values?.[key],
    );
    // Never edited in place: another record may share it.
    const added = values && !same ? await tx.addresses.create({ data: { ...values, store_id, organization_id }, select: { id: true } }) : null;
    await tx.inventory_locations.updateMany({
      where: { id, store_id },
      data: { name, code, type, is_active: true, ...(added ? { address_id: added.id } : {}) },
    });
    return id;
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
    const select = Object.fromEntries(['id', ...LOCATIONS_TRACKED_COLUMNS].map((column) => [column, true]));
    const found = await ctx.tx.inventory_locations.findMany({
      where: { id: { in: [...new Set(ids)] }, store_id: ctx.snapshot.store_id },
      select: select as Prisma.inventory_locationsSelect,
    });
    return Object.fromEntries(found.map(({ id, ...values }) => [id as number, values]));
  }

  // ── Undo (§9.3, §9.4) ─────────────────────────────────────────────────────

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(items: ImportRunItem[], ctx: RevertCtx): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const missing = (list: readonly ImportRunItem[]) => list.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) return { probe, blocks: missing(items) };
    const isOwn = (item: ImportRunItem) => item.entity === this.key && item.action === 'created' && item.entity_id !== null;
    const own = probe.probed(items).filter(isOwn);
    const { store_id } = probe.run;
    const records = own.length
      ? await ctx.tx.inventory_locations.findMany({
          where: { id: { in: own.map((item) => item.entity_id as number) }, store_id },
          select: { id: true, is_active: true, is_default: true, default_for_store: { select: { id: true } } },
        })
      : [];
    const byId = new Map(records.map((record) => [record.id, record]));
    const recordOf = (item: ImportRunItem) => byId.get(item.entity_id as number);
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      missing(items.filter((item) => !isOwn(item))),
      missing(own.filter((item) => !recordOf(item))),
      // Someone already turned it off: there is nothing left to undo.
      own.filter((item) => recordOf(item)?.is_active === false).map((item) => ({ item_id: item.id, reason: 'already_reverted' as const })),
      probe.windowExpired(items),
      // Meanwhile somebody made it the warehouse the store sells from.
      own
        .filter((item) => recordOf(item)?.is_default || recordOf(item)?.default_for_store)
        .map((item) => ({ item_id: item.id, reason: 'used_downstream' as const, ref: { ref_table: 'stores', ref_id: store_id } })),
      await probe.createdDependents(own, { entity_table: ENTITY_TABLE, dependents: LOCATION_DEPENDENTS }),
    );
    return { probe, blocks };
  }

  /** The stock of the same import is given back before (`IMPORT_REVERT_DEPENDENCIES`): what is left is somebody's. */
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
        outcomes.push(this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref));
        continue;
      }
      const id = item.entity_id as number;
      const { store_id } = probe.run;
      const [stock] = await importScopedQueryRaw<{ id: number }[]>(
        ctx.tx as unknown as ExistingRawClient,
        importScopedSql`
          SELECT s."id" FROM "stock_levels" s JOIN "inventory_locations" l ON l."id" = s."location_id"
          WHERE ${tenantSql({ store_id }, 'l')} AND l."id" = ${id}
            AND (s."quantity_on_hand" <> 0 OR s."quantity_reserved" <> 0)
          ORDER BY s."id" LIMIT 1`,
      );
      if (stock) {
        outcomes.push(this.blockedOutcome(item, 'used_downstream', { ref_table: 'stock_levels', ref_id: Number(stock.id) }));
        continue;
      }
      const { count } = await ctx.tx.inventory_locations.updateMany({
        where: { id, store_id, is_active: true, is_default: false, default_for_store: { is: null } },
        data: { is_active: false },
      });
      outcomes.push(
        count > 0
          ? { item_id: item.id, status: 'reverted', message_key: LOCATIONS_REVERT_MESSAGE_KEY }
          : this.blockedOutcome(item, 'used_downstream', { ref_table: 'stores', ref_id: store_id }),
      );
    }
    return outcomes;
  }

  private blockedOutcome(item: ImportRunItem, reason: RevertBlockReason, ref?: LaterActivity['ref']): RevertOutcome {
    if (reason === 'already_reverted') return { item_id: item.id, status: 'reverted', reason };
    return {
      item_id: item.id,
      status: reason === 'not_found' ? 'not_applicable' : 'blocked',
      reason,
      message_key: `imports.revert.blocked.${reason}`,
      ...(ref ? { ref } : {}),
    };
  }
}
