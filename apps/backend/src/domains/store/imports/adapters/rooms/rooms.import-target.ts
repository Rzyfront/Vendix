import { HttpException, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  RequestContextService,
  type RequestContext,
} from '../../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { storeSupportsLodging } from '../../../../../common/helpers/industry-capabilities.helper';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { UnitsService } from '../../../hospitality/units/units.service';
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
  type FieldSpec,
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
import type { AdoptedRows, ImportAdoptionHook, InterruptedRows } from '../../match/import-interrupted';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { contextStoreId, rowError } from '../import-adapter.helpers';

/** Limits of the writer (`CreateUnitsBulkDto`), which the adapter must keep: no DTO runs here. */
export const ROOMS_PER_CALL = 100;
const CODE_MAX = 30;
const FLOOR_MAX = 30;
const ZONE_MAX = 60;

/** Columns of `lodging_units` kept in `after` / `after_hash`. */
export const ROOMS_TRACKED_COLUMNS = ['code', 'unit_type_id', 'floor', 'zone', 'is_active'] as const;

export const ROOMS_REVERT_MESSAGE_KEY = 'imports.revert.rooms.deactivated';

export const ROOMS_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'code',
    label: 'Habitación',
    type: 'string',
    required: true,
    max_length: CODE_MAX,
    synonyms: [
      'habitacion', 'habitaciones', 'numero de habitacion', 'numero habitacion', 'n habitacion', 'no habitacion',
      'nro habitacion', 'codigo de habitacion', 'codigo habitacion', 'nombre de la habitacion', 'cuarto',
      'numero de cuarto', 'codigo', 'numero', 'room', 'room number',
    ],
    examples: ['101', 'Cabaña 1'],
    description: 'Número o nombre de la habitación; no se repite en la tienda.',
  },
  {
    key: 'unit_type',
    label: 'Tipo de habitación',
    type: 'reference',
    required: true,
    max_length: 120,
    synonyms: [
      'tipo de habitacion', 'tipo habitacion', 'tipo de cuarto', 'tipo cuarto', 'categoria de habitacion',
      'clase de habitacion', 'tipo', 'room type',
    ],
    examples: ['Doble'],
    description: 'Nombre o código de un tipo de habitación activo de la tienda.',
  },
  {
    key: 'floor',
    label: 'Piso',
    type: 'string',
    required: false,
    max_length: FLOOR_MAX,
    synonyms: ['piso', 'planta', 'nivel', 'floor'],
    examples: ['1'],
  },
  {
    key: 'zone',
    label: 'Zona',
    type: 'string',
    required: false,
    max_length: ZONE_MAX,
    synonyms: ['zona', 'torre', 'bloque', 'edificio', 'ala', 'zone'],
    examples: ['Torre B'],
  },
  {
    key: 'notes',
    label: 'Notas',
    type: 'text',
    required: false,
    synonyms: ['notas', 'nota', 'observaciones', 'observacion', 'comentarios', 'notes'],
    description: 'Las habitaciones no guardan notas: se avisa y quedan en el archivo original.',
  },
];

interface RoomType {
  id: number;
  name: string;
  code: string | null;
  is_active: boolean;
}

interface RoomsCatalog {
  lodging: boolean;
  /** Room type by its name or its code ({@link looseKey}); a name wins over a code. */
  types: Map<string, RoomType>;
  /** Rooms the store already has, by lower-case code (unique per store). */
  existing: Map<string, { is_active: boolean }>;
}

/** What `createBulk` needs of one row. */
interface RoomInput {
  code: string;
  unit_type_id: number;
  floor: string | null;
  zone: string | null;
}

const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  return String(value).trim() || null;
};

const looseKey = (value: string): string =>
  value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Reason of a writer's refusal (its 4xx), `null` for a failure of the infrastructure. */
function refusalOf(error: unknown): string | null {
  if (!(error instanceof HttpException) || error.getStatus() >= 500) return null;
  const response = error.getResponse() as string | { message?: unknown };
  const message = typeof response === 'string' ? response : response?.message;
  return typeof message === 'string' ? message : error.message;
}

const hasErrorCode = (error: unknown, code: string): boolean =>
  error instanceof VendixHttpException && error.errorCode === code;

/**
 * Rooms of a hotel store (odd/tasks/importador-universal.md §5.3.3
 * «Habitaciones», §9.3; unit u3-18).
 *
 * - One row = one room: number, an ACTIVE room type of the store, optional
 *   floor and zone. A number the store already has is an error, like in the
 *   rooms screen. `lodging_units` has no notes: the row loads and says so.
 * - Writes through `UnitsService.createBulk`, the writer of the screen (D4),
 *   which takes one type, floor and zone per call and at most 100 numbers. It
 *   commits on its own connection (`best_effort`): a refusal is an error of
 *   its row, never of the page.
 * - Undo (D2): `UnitsService.update(id, { is_active: false })` while nobody
 *   reserved the room; with a reservation or a night, `used_downstream`.
 * - Same gate as the controller: a store without `hospitality` loads nothing.
 */
export class RoomsImportTarget implements ImportTargetHandler, ImportAdoptionHook {
  private readonly logger = new Logger(RoomsImportTarget.name);

  readonly key = 'rooms' as const;
  readonly movements: readonly MovementKind[] = ['create'];
  readonly fields = ROOMS_IMPORT_FIELDS;
  readonly relations = [] as const;
  readonly dependsOn = [] as const;
  readonly matchKeys = [['code']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.rooms.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.rooms.revert as readonly string[];
  readonly atomicity = 'page' as const;
  readonly undo = 'best_effort' as const;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly units: UnitsService,
  ) {}

  impact(): 'low' {
    return 'low';
  }

  // ── Validation ─────────────────────────────────────────────────────────────

  async validateRows(stagingRows: ImportStagingRow[], _scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    const storeId = this.requestStore();
    const live = stagingRows.filter((row) => row.status !== 'excluded');
    if (live.length === 0) return [];
    const catalog = await this.catalog(this.prisma.withoutScope() as unknown as Prisma.TransactionClient, storeId, live);
    return live.map((row): ImportRowValidation => {
      if (row.action === 'skip') {
        return { row_id: row.id, status: 'valid', action: 'skip', existing_id: null, issues: [] };
      }
      const { room, issues } = this.read(row.data, catalog);
      return {
        row_id: row.id,
        status: !room ? 'error' : issues.length > 0 ? 'warning' : 'valid',
        action: room ? 'create' : 'error',
        existing_id: null,
        issues,
      };
    });
  }

  /** The room a row asks for, or the errors that keep it out. */
  private read(data: Record<string, unknown> | null | undefined, catalog: RoomsCatalog): { room: RoomInput | null; issues: ImportRowIssue[] } {
    const row = data ?? {};
    if (!catalog.lodging) {
      return { room: null, issues: [rowError('code', 'lodging_industry', ErrorCodes.LODGING_INDUSTRY_001.devMessage)] };
    }
    const issues: ImportRowIssue[] = [];
    const code = text(row.code);
    if (!code) issues.push(rowError('code', 'required', 'Falta el número de la habitación'));
    const typeName = text(row.unit_type);
    const type = typeName ? catalog.types.get(looseKey(typeName)) : undefined;
    if (!typeName) {
      issues.push(rowError('unit_type', 'required', 'Falta el tipo de habitación'));
    } else if (!type) {
      issues.push(rowError('unit_type', 'unit_type_not_found', `No existe el tipo de habitación «${typeName}»; créalo en Hotelería o corrige el nombre`));
    } else if (!type.is_active) {
      issues.push(rowError('unit_type', 'unit_type_inactive', `El tipo de habitación «${type.name}» está inactivo; actívalo en Hotelería`));
    }
    const floor = text(row.floor);
    const zone = text(row.zone);
    for (const [field, label, value, max] of [
      ['code', 'El número de la habitación', code, CODE_MAX],
      ['floor', 'El piso', floor, FLOOR_MAX],
      ['zone', 'La zona', zone, ZONE_MAX],
    ] as const) {
      if (value && value.length > max) issues.push(rowError(field, 'too_long', `${label} admite hasta ${max} caracteres`));
    }
    const existing = code ? catalog.existing.get(code.toLowerCase()) : undefined;
    if (existing) {
      issues.push(
        rowError(
          'code',
          'exists_in_store',
          existing.is_active
            ? 'Ya existe una habitación con ese número'
            : 'Ya existe una habitación inactiva con ese número; actívala en Hotelería',
        ),
      );
    }
    if (issues.length > 0 || !code || !type) return { room: null, issues };
    if (text(row.notes)) {
      issues.push({
        field: 'notes',
        code: 'notes_not_saved',
        message: 'Las habitaciones no guardan notas; quedan en tu archivo original',
        severity: 'warning',
      });
    }
    return { room: { code, unit_type_id: type.id, floor, zone }, issues };
  }

  private async catalog(db: Prisma.TransactionClient, storeId: number, rows: readonly ImportStagingRow[]): Promise<RoomsCatalog> {
    const codes = [...new Set(rows.flatMap((row) => text(row.data?.code)?.toLowerCase() ?? []))];
    const store = await db.stores.findFirst({ where: { id: storeId }, select: { industries: true } });
    const types: RoomType[] = await db.lodging_unit_types.findMany({
      where: { store_id: storeId },
      select: { id: true, name: true, code: true, is_active: true },
      orderBy: { id: 'asc' },
    });
    const existing = codes.length
      ? await importScopedQueryRaw<{ code: string; is_active: boolean }[]>(
          db,
          importScopedSql`SELECT u."code", u."is_active" FROM "lodging_units" u
            WHERE ${tenantSql({ store_id: storeId }, 'u')} AND lower(u."code") = ANY(${codes}::text[])`,
        )
      : [];
    const byKey = new Map<string, RoomType>();
    for (const type of types) if (type.code?.trim()) byKey.set(looseKey(type.code), type);
    for (const type of types) byKey.set(looseKey(type.name), type);
    return {
      lodging: storeSupportsLodging(store?.industries),
      types: byKey,
      existing: new Map(existing.map((unit) => [unit.code.trim().toLowerCase(), { is_active: unit.is_active }])),
    };
  }

  /** Store of the request (API, or the worker's `runIsolated`); closed without one. */
  private requestStore(): number {
    const storeId = contextStoreId();
    if (storeId === null) throw new Error('rooms import target needs a store in the request context');
    return storeId;
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ApplyRowResult[]> {
    const storeId = this.requestStore();
    // The writer takes the store from the request: never another one than the run's.
    if (storeId !== ctx.snapshot.store_id) {
      throw new Error(`rooms import: request context store ${storeId} is not the run store ${ctx.snapshot.store_id}`);
    }
    const catalog = await this.catalog(ctx.tx, storeId, stagingRows);
    const results = new Map<number, ApplyRowResult>();
    const fail = (rowId: number, code: string, message: string, field?: string) =>
      results.set(rowId, { row_id: BigInt(rowId), status: 'error', error: { code, message, ...(field ? { field } : {}) } });

    const groups = new Map<string, { rowId: number; room: RoomInput }[]>();
    const seen = new Set<string>();
    for (const row of stagingRows) {
      if (row.action === 'skip' || row.status === 'excluded') {
        results.set(row.id, { row_id: BigInt(row.id), status: 'skipped' });
        continue;
      }
      const { room, issues } =
        row.action === 'error' || row.status === 'error' ? { room: null, issues: row.issues ?? [] } : this.read(row.data, catalog);
      if (!room) {
        const first = issues.find((i) => i.severity === 'error');
        fail(row.id, first?.code ?? 'invalid_row', first?.message ?? 'La fila tiene errores; corrígela en Revisar', first?.field);
        continue;
      }
      const number = room.code.toLowerCase();
      if (seen.has(number)) {
        fail(row.id, 'duplicate_in_file', 'El número de la habitación se repite en el archivo', 'code');
        continue;
      }
      seen.add(number);
      const key = JSON.stringify([room.unit_type_id, room.floor, room.zone]);
      groups.set(key, [...(groups.get(key) ?? []), { rowId: row.id, room }]);
    }

    for (const group of groups.values()) {
      for (let i = 0; i < group.length; i += ROOMS_PER_CALL) {
        await this.create(group.slice(i, i + ROOMS_PER_CALL), results, fail);
      }
    }
    return stagingRows.map((row) => results.get(row.id) as ApplyRowResult);
  }

  /**
   * Rooms an interrupted page left (§13.4): the number is unique in the store,
   * so the room with the number of the row that the page created is its own.
   * One that somebody moved, or turned off, before «Continuar» goes to a person.
   */
  async adoptCreated({ unmatched, createdByPage }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    if (unmatched.length === 0) return out;
    const { store_id } = ctx.snapshot;
    const codes = [...new Set(unmatched.flatMap((row) => text(row.data?.code)?.toLowerCase() ?? []))];
    const found = await importScopedQueryRaw<{ id: number; code: string; unit_type_id: number; floor: string | null; zone: string | null; is_active: boolean }[]>(
      ctx.tx,
      importScopedSql`SELECT u."id"::int AS id, u."code", u."unit_type_id"::int AS unit_type_id, u."floor", u."zone", u."is_active"
        FROM "lodging_units" u WHERE ${tenantSql({ store_id }, 'u')} AND lower(u."code") = ANY(${codes}::text[])`,
    );
    const own = await createdByPage('rooms', found.map((unit) => unit.id));
    // The rooms are there: without them, `read` tells what the row asked for.
    const catalog: RoomsCatalog = { ...(await this.catalog(ctx.tx, store_id, unmatched)), existing: new Map() };
    const byCode = new Map(found.filter((unit) => own.has(unit.id)).map((unit) => [unit.code.trim().toLowerCase(), unit]));
    for (const row of unmatched) {
      const number = text(row.data?.code)?.toLowerCase();
      const unit = number ? byCode.get(number) : undefined;
      if (!number || !unit) continue;
      byCode.delete(number);
      const { room } = this.read(row.data, catalog);
      const whole =
        room !== null && unit.is_active && unit.unit_type_id === room.unit_type_id && (unit.floor ?? null) === room.floor && (unit.zone ?? null) === room.zone;
      out.set(row.id, whole ? { row_id: BigInt(row.id), status: 'created', entity_id: unit.id } : null);
    }
    return out;
  }

  /**
   * One call of the writer. It refuses the whole call for one bad number: then
   * the rows go one by one and only that one fails. When the infrastructure
   * fails with rooms of the page already created, throwing would lose their
   * items (and their undo), so the rest of the page fails by row instead.
   */
  private async create(
    batch: { rowId: number; room: RoomInput }[],
    results: Map<number, ApplyRowResult>,
    fail: (rowId: number, code: string, message: string, field?: string) => unknown,
  ): Promise<void> {
    const { unit_type_id, floor, zone } = batch[0].room;
    try {
      const created = await this.units.createBulk({
        codes: batch.map(({ room }) => room.code),
        unit_type_id,
        ...(floor ? { floor } : {}),
        ...(zone ? { zone } : {}),
      });
      // The writer answers in the order of the codes, not of the call.
      const ids = new Map<string, number>(created.map((unit) => [unit.code, unit.id]));
      for (const { rowId, room } of batch) {
        const id = ids.get(room.code);
        if (id !== undefined) results.set(rowId, { row_id: BigInt(rowId), status: 'created', entity_id: id });
        else fail(rowId, 'writer_unconfirmed', 'No pudimos confirmar esta habitación; revísala en Hotelería', 'code');
      }
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal !== null && batch.length > 1) {
        for (const one of batch) await this.create([one], results, fail);
        return;
      }
      if (refusal !== null) {
        fail(batch[0].rowId, 'writer_rejected', refusal, hasErrorCode(error, ErrorCodes.LODGING_UNIT_TYPE_FIND_001.code) ? 'unit_type' : 'code');
        return;
      }
      if (![...results.values()].some((r) => r.status === 'created')) throw error;
      this.logger.error(`rooms import: writer failed with rooms of the page already created: ${(error as Error)?.message}`);
      for (const { rowId } of batch) {
        fail(rowId, 'writer_unavailable', 'No pudimos crear esta habitación; revisa si quedó en Hotelería e intenta de nuevo', 'code');
      }
    }
  }

  snapshotBefore(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.readTracked(ids, ctx);
  }

  private async readTracked(ids: number[], ctx: ApplyCtx): Promise<Record<number, object>> {
    if (ids.length === 0) return {};
    const found = await ctx.tx.lodging_units.findMany({
      where: { id: { in: [...new Set(ids)] }, store_id: ctx.snapshot.store_id },
      select: { id: true, code: true, unit_type_id: true, floor: true, zone: true, is_active: true },
    });
    return Object.fromEntries(found.map(({ id, ...values }) => [id, values]));
  }

  // ── Undo (§9.3, §9.4) ──────────────────────────────────────────────────────

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx)).blocks;
  }

  private async assess(
    items: ImportRunItem[],
    ctx: RevertCtx,
  ): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[] }> {
    const missing = (list: ImportRunItem[]) => list.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) return { probe, blocks: missing(items) };
    const isRoom = (item: ImportRunItem) => item.entity === this.key && item.action === 'created' && item.entity_id !== null;
    const rooms = probe.probed(items).filter(isRoom);
    // Store explicit: the item's transaction has no store scope.
    const inactive = rooms.length
      ? await ctx.tx.lodging_units.findMany({
          where: { id: { in: rooms.map((item) => item.entity_id as number) }, store_id: probe.run.store_id, is_active: false },
          select: { id: true },
        })
      : [];
    const off = new Set(inactive.map((unit) => unit.id));
    const blocks = mergeLaterActivity(
      probe.outOfRun(items),
      missing(items.filter((item) => !isRoom(item))),
      // Someone already deactivated it: there is nothing left to undo.
      rooms
        .filter((item) => off.has(item.entity_id as number))
        .map((item) => ({ item_id: item.id, reason: 'already_reverted' as const })),
      probe.windowExpired(items),
      await probe.rooms(rooms),
    );
    return { probe, blocks };
  }

  /** Decides the blocks again, without writing; only a free room is deactivated. */
  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const { probe, blocks } = await this.assess(items, ctx);
    const blocked = new Map(blocks.map((block) => [block.item_id, block]));
    const outcomes: RevertOutcome[] = [];
    for (const item of items) {
      const block = blocked.get(item.id);
      if (item.revert_status === 'reverted' || item.revert_status === 'not_applicable') {
        outcomes.push({
          item_id: item.id,
          status: item.revert_status,
          ...(item.revert_status === 'reverted' ? { reason: 'already_reverted' as const } : {}),
        });
      } else if (block || !probe) {
        outcomes.push(this.blockedOutcome(item, block?.reason ?? 'not_found', block?.ref));
      } else {
        outcomes.push(await this.deactivate(item, probe.run));
      }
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

  /**
   * The writer reads the store from the request and commits on its own
   * connection. If the item's transaction fails afterwards, the next attempt
   * finds the room inactive (`already_reverted`).
   */
  private async deactivate(item: ImportRunItem, run: { store_id: number; organization_id: number }): Promise<RevertOutcome> {
    const failed: RevertOutcome = { item_id: item.id, status: 'failed', message_key: 'imports.revert.failed' };
    const contextStore = contextStoreId();
    if (contextStore !== null && contextStore !== run.store_id) {
      this.logger.warn(`undo of room item ${item.id}: context store ${contextStore} is not the run store ${run.store_id}; left untouched`);
      return failed;
    }
    const write = () => this.units.update(item.entity_id as number, { is_active: false });
    try {
      if (contextStore !== null) await write();
      else {
        const context = { store_id: run.store_id, organization_id: run.organization_id, is_super_admin: false, is_owner: false };
        await RequestContextService.runIsolated(context as RequestContext, write);
      }
    } catch (error) {
      // Reserved between the check and the write: the writer's own guard.
      if (hasErrorCode(error, ErrorCodes.LODGING_UNIT_IN_USE_001.code)) return this.blockedOutcome(item, 'used_downstream');
      if (hasErrorCode(error, ErrorCodes.LODGING_UNIT_FIND_001.code)) return this.blockedOutcome(item, 'not_found');
      if (refusalOf(error) === null) throw error;
      this.logger.warn(`undo of room item ${item.id}: ${(error as Error).message}`);
      return failed;
    }
    return { item_id: item.id, status: 'reverted', message_key: ROOMS_REVERT_MESSAGE_KEY };
  }
}
