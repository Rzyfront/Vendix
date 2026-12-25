import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { Prisma, tables as TableRow } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { QrService } from '@common/services/qr.service';
import { S3Service } from '@common/services/s3.service';
import { localDateString, resolveStoreTimezoneOrDefault } from '@common/utils/store-timezone.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { SettingsService } from '../settings/settings.service';
import {
  assertTableSessionSettled,
  blocksCloseWithoutPayment,
} from './utils/table-unpaid-balance.util';
import {
  buildTableAccountSummary,
  TABLE_ACCOUNT_ORDER_SELECT,
  TableAccountLineGroup,
  tableAccountLinesQuery,
  TableAccountSummary,
} from './utils/table-account-summary.util';
import {
  compareTableNames,
  groupTablesByZone,
  type OrderableTable,
  sortTables,
  tableZoneKey,
} from './utils/table-order.util';
import {
  BulkCreateTablesDto,
  BulkPreviewQueryDto,
  CreateTableDto,
  ReorderTablesDto,
  UpdateTableDto,
  UpdateTablePositionsDto,
  TableQueryDto,
  TableStatus,
} from './dto';

/**
 * Result shape of a single floor-map row. Extends the base `tables`
 * record with a `session` field (the active `table_sessions` row, if
 * any) and a normalized `effective_status` (the table status OR 'occupied'
 * if a session is open, regardless of the persisted `status` field).
 */
export interface FloorMapTable {
  id: number;
  store_id: number;
  name: string;
  zone: string | null;
  capacity: number | null;
  status: TableStatus;
  pos_x: number | null;
  pos_y: number | null;
  sort_order?: number | null;
  created_at: Date | null;
  updated_at: Date | null;
  /** Ids de los meseros asignados a la mesa (pivote `table_waiters`). */
  waiter_user_ids: number[];
  active_session: {
    id: number;
    order_id: number;
    opened_by: number | null;
    waiter: {
      id: number;
      first_name: string;
      last_name: string;
    } | null;
    opened_at: Date;
    paid_at: Date | null;
    closed_at: Date | null;
    guest_count: number | null;
    /**
     * QUI-1316 — a quién pertenece la cuenta, para la tarjeta del plano: el
     * alias de la mesa o el nombre del cliente registrado. `null` cuando la
     * cuenta es de consumidor final.
     */
    customer_label: string | null;
    /** QUI-1326 — productos, fase y saldo de la cuenta (pestaña «Ocupadas»). */
    account: TableAccountSummary | null;
  } | null;
  effective_status: TableStatus;
  pending_bookings?: Array<{
    id: number;
    booking_number: string;
    date: string | Date;
    start_time: string;
    end_time: string;
    status: string;
    customer: {
      id: number;
      first_name: string;
      last_name: string;
      phone: string | null;
    } | null;
    product: { id: number; name: string } | null;
  }>;
}

/**
 * Marca de la tienda que acompaña al QR de mesa para que el cartel imprimible
 * del panel pueda estamparla sin adivinar. Todos los campos son anulables: una
 * tienda sin logo, sin color o recién creada imprime igual.
 */
export interface TableQrBrand {
  primary_color: string | null;
  /** URL FIRMADA y lista para un `<img src>`, nunca la clave cruda de S3. */
  logo_url: string | null;
  store_name: string | null;
}

/** Respuesta de `POST /store/tables/bulk` (QUI-899). */
export interface BulkCreateTablesResult {
  count: number;
  first_name: string;
  last_name: string;
  tables: TableRow[];
}

/** Respuesta de `GET /store/tables/bulk/preview` (QUI-1386). */
export interface BulkTablesPreview {
  first_name: string;
  last_name: string;
  /** Last table already numbered with that base name; `null` = starts at 1. */
  continues_after: string | null;
}

/** Una zona de «Reordenar mesas» (QUI-1386). */
export interface TableZoneOrder {
  zone: string | null;
  tables: Array<{ id: number; name: string }>;
  /** The same tables by number, for «Ordenar por número». */
  by_number: number[];
}

/** Namespace of the per-store lock that serializes bulk creation and reordering. */
const TABLES_LOCK_KEY = 1386;

/**
 * Grid used to lay out a bulk batch on the floor map. Mirrors the
 * auto-placement constants of the admin floor map (table 150×116 px +
 * 24 px gap, 5 columns) so the batch never stacks.
 */
const BULK_GRID_COLS = 5;
const BULK_GRID_STEP_X = 150 + 24;
const BULK_GRID_STEP_Y = 116 + 24;
const BULK_DEFAULT_PREFIX = 'Mesa';
const TABLE_NAME_MAX_LENGTH = 100;

/** The first `count` grid slots from the origin that touch no placed table. */
function freeBulkSlots(
  origin: { x: number; y: number },
  count: number,
  placed: Array<{ pos_x: number | null; pos_y: number | null }>,
): Array<{ x: number; y: number }> {
  const slots: Array<{ x: number; y: number }> = [];
  for (let i = 0; slots.length < count; i++) {
    const x = origin.x + (i % BULK_GRID_COLS) * BULK_GRID_STEP_X;
    const y = origin.y + Math.floor(i / BULK_GRID_COLS) * BULK_GRID_STEP_Y;
    const taken = placed.some(
      (table) =>
        table.pos_x != null &&
        table.pos_y != null &&
        Math.abs(table.pos_x - x) < BULK_GRID_STEP_X &&
        Math.abs(table.pos_y - y) < BULK_GRID_STEP_Y,
    );
    if (!taken) slots.push({ x, y });
  }
  return slots;
}

/** Normalizes the typed base name: trims, collapses spaces, drops a trailing number. */
function normalizeBulkPrefix(raw: string | undefined): string {
  const base = (raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s*\d+$/, '')
    .trim();
  return base || BULK_DEFAULT_PREFIX;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Trae con cada mesa los ids de sus meseros asignados. */
const TABLE_WAITERS_INCLUDE = {
  table_waiters: {
    select: { user_id: true },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.tablesInclude;

type TableWithWaiters = Prisma.tablesGetPayload<{
  include: typeof TABLE_WAITERS_INCLUDE;
}>;

/**
 * Ids del pivote para exponerlos como `waiter_user_ids`, el mismo campo que
 * recibe el guardado. Sin él, el formulario de la mesa abre sin meseros y al
 * guardar borra los que ya estaban.
 */
function toWaiterUserIds(
  waiters: Array<{ user_id: number }> | null | undefined,
): number[] {
  return (waiters ?? []).map((tw) => tw.user_id);
}

/** Respuesta de `GET /store/tables/:id/qr`. */
export interface TableQrResult {
  public_url: string;
  qr_data_url: string;
  brand: TableQrBrand;
}

/**
 * TablesService
 *
 * Store-scoped CRUD for the `tables` and `table_sessions` domain of the
 * Restaurant Suite (Fase E).
 *
 * Responsibilities:
 *  - CRUD on `tables`.
 *  - Floor-map projection: every table + its active session (if any).
 *  - Helpers used by `TableSessionsService` (getActiveSession,
 *    findByZone).
 *
 * Tenant scope: every read/write relies on `StorePrismaService`
 * auto-scoping. Cross-store access is impossible.
 *
 * Floor-map is intentionally a single round-trip endpoint to power the
 * store-admin "mesas" view. It uses `findMany` + a manual filter for
 * active sessions (closed_at IS NULL), avoiding the need for a second
 * `findUnique` per row.
 */
@Injectable()
export class TablesService {
  private readonly logger = new Logger(TablesService.name);

  constructor(
    private prisma: StorePrismaService,
    private readonly qrService: QrService,
    private readonly notificationsSseService?: NotificationsSseService,
    private readonly s3Service?: S3Service,
    private readonly settingsService?: SettingsService,
  ) {}

  // ------------------------------------------------------------------ helpers
  private requireStoreId(): number {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }

  async getById(id: number) {
    const table = await this.prisma.tables.findFirst({ where: { id } });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }
    return table;
  }

  async findByZone(zone: string) {
    return sortTables(await this.prisma.tables.findMany({ where: { zone } }));
  }

  /**
   * QUI-1313 — with «No permitir cerrar mesa sin pago» on, a table is not
   * freed while the order of its last session still has a balance. An order
   * that now lives in an OPEN session of another table (transfer, ADR-07
   * reassignment) is that table's debt, not this one's.
   */
  private async assertLastSessionSettled(tableId: number): Promise<void> {
    if (!this.settingsService) return;
    const settings = await this.settingsService.getSettings();
    if (!blocksCloseWithoutPayment(settings)) return;
    const last = await this.prisma.table_sessions.findFirst({
      where: { table_id: tableId },
      orderBy: { opened_at: 'desc' },
      select: { order_id: true, paid_at: true },
    });
    if (!last) return;
    const openElsewhere = await this.prisma.table_sessions.findFirst({
      where: { order_id: last.order_id, closed_at: null },
      select: { id: true },
    });
    if (openElsewhere) return;
    await assertTableSessionSettled(this.prisma, last, 'release');
  }

  /**
   * Returns the OPEN table_session for a table (closed_at IS NULL), or
   * null if there is none. Throws nothing — callers decide how to react.
   */
  async getActiveSession(tableId: number) {
    return this.prisma.table_sessions.findFirst({
      where: { table_id: tableId, closed_at: null },
      orderBy: { opened_at: 'desc' },
    });
  }

  /**
   * Returns the ids of staff users currently assigned as waiters for a
   * table. Navigates via the `tables` parent so the call stays inside
   * the store-scoped client (the `tables` model is in
   * `StorePrismaService.store_scoped_models`); the relation join to
   * `table_waiters` is therefore transitively scoped. Returns an empty
   * array if the table does not belong to the current store.
   *
   * Public so other services (e.g. EcommerceTablesService) can resolve
   * the assigned waiter for a given public_token without re-querying.
   */
  async getAssignedWaiterUserIds(tableId: number): Promise<number[]> {
    const table = await this.prisma.tables.findFirst({
      where: { id: tableId },
      include: {
        table_waiters: { select: { user_id: true } },
      },
    });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }
    return table.table_waiters.map((tw) => tw.user_id);
  }

  // -------------------------------------------------------- waiter pivote
  /**
   * STAFF-only guard for `waiter_user_ids`. Each id must:
   *  (a) have a `store_users` row in this store, AND
   *  (b) carry NO role named `customer` (we look at the user_roles
   *      join via the relation to `roles`).
   *
   * Throws BadRequestException("Uno o más usuarios no son staff de la
   * tienda") on the first violation. Called BEFORE opening the
   * transaction so a bad payload fails fast with no DB writes.
   *
   * Note: `store_users` / `user_roles` / `users` are NOT in
   * `store_scoped_models` (the latter two simply have no store_id
   * column). The `where: { user_id: { in: userIds } }` filter and the
   * `store_users` member check together make this safe by transitive
   * trust — every candidate user_id has been confirmed to belong to
   * this store before this helper returns.
   */
  private async assertStaffUserIds(
    storeId: number,
    userIds: number[],
  ): Promise<void> {
    if (userIds.length === 0) return;

    // (a) membership in this store
    const members = await this.prisma.store_users.findMany({
      where: { store_id: storeId, user_id: { in: userIds } },
      select: { user_id: true },
    });
    const memberSet = new Set(members.map((m) => m.user_id));
    for (const uid of userIds) {
      if (!memberSet.has(uid)) {
        throw new BadRequestException(
          'Uno o más usuarios no son staff de la tienda',
        );
      }
    }

    // (b) none may have the `customer` role
    const customerRoles = await this.prisma.user_roles.findMany({
      where: {
        user_id: { in: userIds },
        roles: { name: 'customer' },
      },
      select: { user_id: true },
    });
    if (customerRoles.length > 0) {
      throw new BadRequestException(
        'Uno o más usuarios no son staff de la tienda',
      );
    }
  }

  /**
   * Synchronizes the `table_waiters` pivot for a given table inside an
   * existing `$transaction`. Three modes driven by the input:
   *
   *   - `undefined` → no-op (caller asked us to preserve current state;
   *     update-only behavior).
   *   - `[]`        → clear all waiters for this table.
   *   - `[a,b,...]` → remove anyone NOT in the list, then insert any
   *     new ids (idempotent via `skipDuplicates` against the
   *     (table_id, user_id) unique constraint).
   *
   * IMPORTANT: the caller MUST have already verified that the table
   * belongs to this store (via `tables.findFirst`) before opening the
   * transaction. `table_waiters` is ALSO registered in the StorePrisma
   * relational scope map (`table: { store_id }`), so direct read/update/
   * delete operations are tenant-filtered defensively; the transitive
   * trust on `table_id` here is a second layer, not the only one. Note
   * `createMany` is intentionally NOT store-injected (relational models
   * skip the create branch), so the insert below still works as written.
   */
  private async syncTableWaiters(
    tx: Prisma.TransactionClient,
    tableId: number,
    waiterUserIds: number[] | undefined,
  ): Promise<void> {
    if (waiterUserIds === undefined) return;
    if (waiterUserIds.length === 0) {
      await tx.table_waiters.deleteMany({ where: { table_id: tableId } });
      return;
    }
    await tx.table_waiters.deleteMany({
      where: { table_id: tableId, user_id: { notIn: waiterUserIds } },
    });
    await tx.table_waiters.createMany({
      data: waiterUserIds.map((uid) => ({
        table_id: tableId,
        user_id: uid,
      })),
      skipDuplicates: true,
    });
  }

  /**
   * QUI-1396 — algo que el plano muestra de esta mesa cambió fuera de este
   * servicio (su reserva, el cliente de su cuenta): las pantallas releen solo
   * esa mesa. Siempre después de guardar; un fallo del aviso no rompe nada.
   */
  announceTableChanged(storeId: number, tableId: number): void {
    this.emitTableEvent(storeId, 'table_status_changed', { table_id: tableId });
  }

  private emitTableEvent(
    storeId: number,
    type:
      | 'table_status_changed'
      | 'table_updated'
      | 'table_created'
      | 'table_deleted',
    data: Record<string, unknown>,
  ): void {
    if (!this.notificationsSseService) return;
    try {
      this.notificationsSseService.push(storeId, {
        id: 0,
        type,
        title: 'Mesa actualizada',
        body: 'El plano de mesas ha sido actualizado',
        data,
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      this.logger.warn(
        `Failed to push table event (${type}): ${(err as Error).message}`,
      );
    }
  }

  // ----------------------------------------------------------------- CRUD
  async create(dto: CreateTableDto) {
    const storeId = this.requireStoreId();

    // (store_id, name) is unique — surface a friendly error instead of P2002.
    const dup = await this.prisma.tables.findFirst({
      where: { name: dto.name },
    });
    if (dup) {
      throw new VendixHttpException(ErrorCodes.TABLE_DUP_NAME);
    }

    // Fail fast on bad waiter ids BEFORE opening the transaction —
    // saves a round-trip when the payload is malformed.
    if (dto.waiter_user_ids && dto.waiter_user_ids.length > 0) {
      await this.assertStaffUserIds(storeId, dto.waiter_user_ids);
    }

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const table = await tx.tables.create({
          data: {
            store_id: storeId,
            name: dto.name,
            zone: dto.zone ?? null,
            capacity: dto.capacity ?? null,
            status: dto.status ?? 'available',
            pos_x: dto.pos_x ?? null,
            pos_y: dto.pos_y ?? null,
            public_token: uuidv4(),
            updated_at: new Date(),
          },
        });

        await this.syncTableWaiters(tx, table.id, dto.waiter_user_ids);

        return table;
      });

      this.emitTableEvent(storeId, 'table_created', {
        table_id: created.id,
        status: created.status,
        name: created.name,
      });

      return created;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(ErrorCodes.TABLE_DUP_NAME);
      }
      throw error;
    }
  }

  /**
   * One bulk creation or reorder at a time per store: the next one waits and
   * reads what the previous one left. Released when the transaction ends.
   */
  private async lockStoreTables(
    tx: Prisma.TransactionClient,
    storeId: number,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TABLES_LOCK_KEY}::integer, ${storeId}::integer)`;
  }

  /**
   * Names of a batch: they continue from the highest `<prefix> <n>` already in
   * the store (any case or spacing, "Mesa7" included). Gaps are not filled.
   */
  private async planBulkNames(
    db: Pick<Prisma.TransactionClient, 'tables'>,
    storeId: number,
    dto: BulkPreviewQueryDto,
  ): Promise<{ names: string[]; continuesAfter: string | null }> {
    const prefix = normalizeBulkPrefix(dto.name_prefix);
    const existing = await db.tables.findMany({
      where: {
        store_id: storeId, // explicit: inside a transaction the client is not scoped
        name: { startsWith: prefix, mode: 'insensitive' },
      },
      select: { name: true },
    });
    const numbered = new RegExp(`^${escapeRegExp(prefix)}\\s*(\\d+)$`, 'i');
    let highest = 0;
    for (const { name } of existing) {
      const n = Number(numbered.exec(name.trim())?.[1] ?? 0);
      if (Number.isSafeInteger(n)) highest = Math.max(highest, n);
    }

    const names = Array.from(
      { length: dto.quantity },
      (_, i) => `${prefix} ${highest + i + 1}`,
    );
    if (names[names.length - 1].length > TABLE_NAME_MAX_LENGTH) {
      throw new BadRequestException(
        `Los nombres generados superan ${TABLE_NAME_MAX_LENGTH} caracteres; usa un nombre base más corto`,
      );
    }
    return {
      names,
      continuesAfter: highest > 0 ? `${prefix} ${highest}` : null,
    };
  }

  /** QUI-1386 — what `bulkCreate` would create right now. Writes nothing. */
  async previewBulk(dto: BulkPreviewQueryDto): Promise<BulkTablesPreview> {
    const { names, continuesAfter } = await this.planBulkNames(
      this.prisma,
      this.requireStoreId(),
      dto,
    );
    return {
      first_name: names[0],
      last_name: names[names.length - 1],
      continues_after: continuesAfter,
    };
  }

  /**
   * Creates `dto.quantity` tables with the same configuration (QUI-899).
   *
   * The first batch of 4 yields "Mesa 1".."Mesa 4" and a later batch of 6
   * yields "Mesa 5".."Mesa 10" (see `planBulkNames`). Numbering, positions,
   * tables and waiters go in ONE transaction under the store lock: two people
   * creating at once never repeat a name nor leave a half-created batch.
   */
  async bulkCreate(dto: BulkCreateTablesDto): Promise<BulkCreateTablesResult> {
    const storeId = this.requireStoreId();
    const waiterUserIds = dto.waiter_user_ids ?? [];

    // Fail fast on bad waiter ids BEFORE any read or write.
    if (waiterUserIds.length > 0) {
      await this.assertStaffUserIds(storeId, waiterUserIds);
    }

    const hasOrigin = dto.pos_x != null || dto.pos_y != null;

    try {
      const tables = await this.prisma.$transaction(
        async (tx) => {
          await this.lockStoreTables(tx, storeId);
          const { names } = await this.planBulkNames(tx, storeId, dto);
          if (dto.expected_first_name && dto.expected_first_name !== names[0]) {
            throw new VendixHttpException(ErrorCodes.TABLES_CHANGED_001);
          }
          const slots = hasOrigin
            ? freeBulkSlots(
                { x: dto.pos_x ?? 0, y: dto.pos_y ?? 0 },
                names.length,
                await tx.tables.findMany({
                  where: {
                    store_id: storeId,
                    pos_x: { not: null },
                    pos_y: { not: null },
                  },
                  select: { pos_x: true, pos_y: true },
                }),
              )
            : [];

          const created: TableRow[] = [];
          for (let i = 0; i < names.length; i++) {
            created.push(
              await tx.tables.create({
                data: {
                  store_id: storeId,
                  name: names[i],
                  zone: dto.zone ?? null,
                  capacity: dto.capacity ?? null,
                  status: dto.status ?? 'available',
                  pos_x: slots[i]?.x ?? null,
                  pos_y: slots[i]?.y ?? null,
                  public_token: uuidv4(),
                  updated_at: new Date(),
                },
              }),
            );
          }

          if (waiterUserIds.length > 0) {
            // `table_waiters` is relational-scoped; every table_id comes
            // from rows just created in this store, inside this transaction.
            await tx.table_waiters.createMany({
              data: created.flatMap((table) =>
                waiterUserIds.map((uid) => ({
                  table_id: table.id,
                  user_id: uid,
                })),
              ),
              skipDuplicates: true,
            });
          }

          return created;
        },
        { timeout: 20_000 },
      );

      this.emitTableEvent(storeId, 'table_created', {
        table_ids: tables.map((t) => t.id),
        count: tables.length,
      });

      return {
        count: tables.length,
        first_name: tables[0].name,
        last_name: tables[tables.length - 1].name,
        tables,
      };
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(ErrorCodes.TABLE_DUP_NAME);
      }
      throw error;
    }
  }

  /** QUI-1386 — las mesas por zona, en su orden actual, para reordenarlas. */
  async getOrder(): Promise<TableZoneOrder[]> {
    this.requireStoreId();
    const tables: OrderableTable[] = await this.prisma.tables.findMany({
      select: { id: true, name: true, zone: true, sort_order: true },
    });
    return groupTablesByZone(tables).map((group) => ({
      zone: group.zone,
      tables: group.tables.map(({ id, name }) => ({ id, name })),
      by_number: [...group.tables].sort(compareTableNames).map(({ id }) => id),
    }));
  }

  /**
   * QUI-1386 — guarda el orden de una zona para todo el equipo. Solo escribe
   * `sort_order`. Si el orden pedido es el de número, no se guarda ninguno: así
   * las mesas nuevas siguen entrando por número. Las que se borraron o
   * cambiaron de zona mientras tanto se ignoran.
   */
  async reorder(dto: ReorderTablesDto): Promise<TableZoneOrder[]> {
    const storeId = this.requireStoreId();
    const zone = tableZoneKey(dto.zone);

    await this.prisma.$transaction(async (tx) => {
      await this.lockStoreTables(tx, storeId);
      // Explicit store_id: inside a transaction the client is not scoped.
      const rows: OrderableTable[] = await tx.tables.findMany({
        where: { store_id: storeId },
        select: { id: true, name: true, zone: true },
      });
      const inZone = new Map<number, OrderableTable>(
        rows
          .filter((table) => tableZoneKey(table.zone) === zone)
          .map((table) => [table.id, table]),
      );
      const wanted = dto.table_ids.flatMap((id) => inZone.get(id) ?? []);
      if (wanted.length === 0) {
        throw new VendixHttpException(ErrorCodes.TABLES_CHANGED_001);
      }

      await tx.tables.updateMany({
        where: { store_id: storeId, id: { in: [...inZone.keys()] } },
        data: { sort_order: null },
      });
      const byNumber = [...wanted].sort(compareTableNames);
      if (wanted.some((table, i) => table.id !== byNumber[i].id)) {
        const ids = wanted.map((table) => table.id);
        await tx.$executeRaw`
          UPDATE "tables" SET "sort_order" = v.position::int
          FROM unnest(${ids}::int[]) WITH ORDINALITY AS v(id, position)
          WHERE "tables"."id" = v.id AND "tables"."store_id" = ${storeId}`;
      }
    });

    this.emitTableEvent(storeId, 'table_updated', { zone, reordered: true });
    return this.getOrder();
  }

  async findAll(query: TableQueryDto) {
    const {
      page = 1,
      limit = 50,
      search,
      status,
      zone,
    } = query ?? {};
    const skip = (page - 1) * limit;

    const where: Prisma.tablesWhereInput = {
      ...(status && { status }),
      ...(zone && { zone }),
      ...(search && {
        name: { contains: search, mode: 'insensitive' },
      }),
    };

    // El orden sale de TODAS las mesas y después se corta la página: así una
    // mesa ocupa el mismo lugar con filtros, sin ellos y en cualquier página.
    const [all, matches] = await Promise.all([
      this.prisma.tables.findMany({
        select: { id: true, name: true, zone: true, sort_order: true },
      }) as Promise<OrderableTable[]>,
      this.prisma.tables.findMany({ where, select: { id: true } }) as Promise<
        Array<{ id: number }>
      >,
    ]);
    const matching = new Set(matches.map((table) => table.id));
    const ordered = sortTables(all).filter((table) => matching.has(table.id));
    const total = ordered.length;
    const pageIds = ordered.slice(skip, skip + limit).map((table) => table.id);
    const rows: TableWithWaiters[] = await this.prisma.tables.findMany({
      where: { id: { in: pageIds } },
      include: TABLE_WAITERS_INCLUDE,
    });
    const byId = new Map<number, TableWithWaiters>(
      rows.map((row) => [row.id, row]),
    );

    return {
      data: pageIds
        .flatMap((id) => byId.get(id) ?? [])
        .map(({ table_waiters, ...table }) => ({
          ...table,
          waiter_user_ids: toWaiterUserIds(table_waiters),
        })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const table = await this.getById(id);
    const [active_session, waiter_user_ids] = await Promise.all([
      this.getActiveSession(id),
      this.getAssignedWaiterUserIds(id),
    ]);
    return { ...table, waiter_user_ids, active_session };
  }

  // --------------------------------------------------------------- QR por mesa
  /**
   * Resuelve el dominio ecommerce primario activo de la tienda.
   *
   * Replica la lógica de `EcommerceService.findPrimaryEcommerceDomain`
   * (privado en ese servicio — fuera de scope importarlo). Query directa
   * a `domain_settings` filtrando por store_id + domain_type 'ecommerce'
   * + status 'active' + is_primary true.
   */
  private async findPrimaryEcommerceDomain(storeId: number) {
    return this.prisma.domain_settings.findFirst({
      where: {
        store_id: storeId,
        domain_type: 'ecommerce',
        status: 'active',
        is_primary: true,
      },
      orderBy: { updated_at: 'desc' },
    });
  }

  /**
   * Construye la URL completa del dominio. Replica
   * `EcommerceService.buildEcommerceUrl` (privado). Si el hostname ya
   * incluye protocolo, se devuelve tal cual; si no, se prefija https://.
   */
  private buildEcommerceUrl(hostname: string): string {
    if (hostname.startsWith('http://') || hostname.startsWith('https://')) {
      return hostname;
    }
    return `https://${hostname}`;
  }

  /**
   * Calcula la luminancia relativa WCAG de un hex de marca y decide si es
   * lo bastante oscuro para teñir el QR sin arriesgar la lectura.
   *
   * IMPORTANTE: el umbral (0.35) protege la ESCANEABILIDAD, no la estética.
   * Por encima de él, la tinta de marca no da suficiente contraste contra el
   * fondo blanco del QR y el lector puede fallar — en ese caso se ignora el
   * color de marca y se vuelve al negro clásico, que siempre escanea.
   *
   * Acepta `#RGB` y `#RRGGBB`, con o sin `#`. Cualquier hex que no parsea
   * cae a negro (mismo criterio de "nunca reventar" que `QrService`).
   */
  private resolveQrDarkColor(primaryHex: string | null | undefined): string {
    const FALLBACK = '#000000';
    if (!primaryHex) return FALLBACK;

    let hex = primaryHex.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      hex = hex
        .split('')
        .map((c) => c + c)
        .join('');
    }
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) return FALLBACK;

    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);

    const linearize = (channel: number) => {
      const c = channel / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };

    const luminance =
      0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);

    return luminance < 0.35 ? `#${hex}` : FALLBACK;
  }

  /**
   * El QR de una mesa que ya lo tiene, sin crear nada: `null` si todavía no.
   * `getQr` genera el token en la primera lectura; una consulta no debe hacerlo.
   */
  async getExistingQr(id: number): Promise<TableQrResult | null> {
    const table = await this.getById(id);
    return table.public_token ? this.getQr(id) : null;
  }

  /**
   * Genera la URL pública de la mesa + el QR (data URL PNG) que apunta a
   * esa URL. El QR contiene `${ecommerceUrl}/?mesa=${public_token}`.
   *
   * A 80 mm impresos (tarjeta tipo cartel), 320 px equivalen a ~108 DPI:
   * se ve pixelado en papel. 800 px dan ~254 DPI, nítido para impresión.
   *
   * El QR se tiñe con `branding.primary_color` de la tienda SOLO cuando
   * ese color es lo bastante oscuro (ver `resolveQrDarkColor`); si no hay
   * color de marca, la fila de settings no existe, o el color es demasiado
   * claro, el QR se genera en negro clásico.
   *
   * Reutiliza `QrService.generateDataUrl` (common/services/qr.service) —
   * inyectado en el módulo. La resolución del dominio primario se
   * replica localmente porque `EcommerceService.findPrimaryEcommerceDomain`
   * es privado (ver arriba).
   */
  async getQr(id: number): Promise<TableQrResult> {
    const storeId = this.requireStoreId();
    const table = await this.getById(id);

    if (!table.public_token) {
      // Mesa creada antes de la migración que añadió public_token.
      // Genera el token on-demand para que el QR funcione.
      const updated = await this.prisma.tables.update({
        where: { id },
        data: { public_token: uuidv4(), updated_at: new Date() },
      });
      table.public_token = updated.public_token;
    }

    const domain = await this.findPrimaryEcommerceDomain(storeId);
    if (!domain) {
      throw new VendixHttpException(
        ErrorCodes.ORG_DOMAIN_001,
        'No hay un dominio ecommerce principal activo para generar el QR de la mesa',
      );
    }

    // Lectura defensiva: la fila puede no existir, `settings` puede ser
    // null, y `branding` puede faltar dentro del JSON. Cualquiera de esos
    // casos deja `primaryColor` en `undefined` → QR negro, sin lanzar error.
    const [settingsRow, store] = await Promise.all([
      this.prisma.store_settings.findUnique({
        where: { store_id: storeId },
        select: { settings: true },
      }),
      this.prisma.stores.findUnique({
        where: { id: storeId },
        select: { name: true, logo_url: true },
      }),
    ]);
    const branding = (
      settingsRow?.settings as {
        branding?: {
          primary_color?: string;
          logo_url?: string | null;
          name?: string;
        };
      } | null
    )?.branding;
    const darkColor = this.resolveQrDarkColor(branding?.primary_color);

    const baseUrl = this.buildEcommerceUrl(domain.hostname);
    const publicUrl = `${baseUrl}/?mesa=${table.public_token}`;
    const qrDataUrl = await this.qrService.generateDataUrl(
      publicUrl,
      800,
      darkColor,
    );

    return {
      public_url: publicUrl,
      qr_data_url: qrDataUrl,
      brand: await this.resolveQrBrand(branding, store),
    };
  }

  /**
   * Marca del cartel imprimible del QR, resuelta EN EL BACKEND a propósito.
   *
   * El frontend no puede resolverla solo: en `store_settings.settings.branding`
   * y en `stores.logo_url` el logo se guarda como **clave de S3**, no como URL
   * — es la misma clave que escribe la tarjeta "LOGO DE LA APP" de
   * `settings/general/negocio` (`SettingsService.updateSettings`, sección
   * `app`, que además sincroniza `stores.logo_url`). Pintar esa clave en un
   * `<img src>` produce una ruta relativa que da 404 y el cartel sale sin logo.
   *
   * Por eso aquí se firma con `S3Service.signUrl` (24 h de validez, de sobra
   * para el ciclo abrir-modal → imprimir) y se devuelve ya lista para el
   * `<img>`. `signUrl` también devuelve tal cual una URL externa que no sea de
   * S3, así que una tienda con el logo en otro host sigue funcionando.
   *
   * Precedencia del logo: `branding.logo_url` (lo que el panel de branding
   * guardó) y, si está vacío, `stores.logo_url` (el espejo que escribe la
   * misma tarjeta). Es la MISMA precedencia que usa `SettingsService.getSettings`
   * para construir `app.logo_url`, la que ve el panel.
   *
   * El nombre prioriza `stores.name` porque `branding.name` arrastra el default
   * literal `'Vendix'` de `getDefaultStoreSettings()` en toda tienda que nunca
   * tocó el bloque: estampar la marca de la plataforma en el cartel de un
   * restaurante sería peor que no estampar nada.
   */
  private async resolveQrBrand(
    branding:
      | { primary_color?: string; logo_url?: string | null; name?: string }
      | undefined,
    store: { name: string | null; logo_url: string | null } | null,
  ): Promise<TableQrBrand> {
    const logoKey = branding?.logo_url || store?.logo_url || null;

    let logoUrl: string | null = null;
    try {
      logoUrl = (await this.s3Service?.signUrl(logoKey)) ?? null;
    } catch (error) {
      // Un fallo al firmar (credenciales, clave inexistente) NO puede tumbar la
      // generación del QR: el cartel se imprime sin logo, que es degradación
      // aceptable, y el QR —lo único imprescindible— sigue saliendo.
      this.logger.warn(
        `No se pudo firmar el logo de la tienda para el cartel QR: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      logoUrl = null;
    }

    return {
      primary_color: branding?.primary_color ?? null,
      logo_url: logoUrl,
      store_name: store?.name ?? branding?.name ?? null,
    };
  }

  async update(id: number, dto: UpdateTableDto) {
    const storeId = this.requireStoreId();
    const current = await this.getById(id);

    if (dto.name) {
      const dup = await this.prisma.tables.findFirst({
        where: {
          name: dto.name,
          id: { not: id },
        },
      });
      if (dup) {
        throw new VendixHttpException(ErrorCodes.TABLE_DUP_NAME);
      }
    }

    // State-transition guard: a table with an OPEN session (closed_at IS
    // NULL) cannot be moved to a "free" status — `available` or `reserved`
    // — because doing so would orphan the open check. `occupied` and
    // `cleaning` are always allowed (they reflect the table being in use
    // or being reset). Reuses the existing TABLE_INVALID_STATUS code; no
    // new error code is introduced.
    if (dto.status === 'available' || dto.status === 'reserved') {
      const activeSession = await this.getActiveSession(id);
      if (activeSession) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_INVALID_STATUS,
          `La mesa tiene una cuenta abierta; no puede marcarse como "${dto.status}"`,
        );
      }
      // QUI-1313 — liberar (de ocupada/en limpieza a libre/reservada) una
      // mesa cuya última cuenta tiene saldo, con «No permitir cerrar mesa sin
      // pago» activo. Una mesa que ya está libre o reservada no se libera:
      // cambiarla entre esos dos estados no bloquea nada.
      if (current.status === 'occupied' || current.status === 'cleaning') {
        await this.assertLastSessionSettled(id);
      }
    }

    // Validate the waiter payload ONLY when the caller provided one.
    // `undefined` means "preserve current assignment", so no validation
    // is needed.
    if (dto.waiter_user_ids && dto.waiter_user_ids.length > 0) {
      await this.assertStaffUserIds(storeId, dto.waiter_user_ids);
    }

    const data: Prisma.tablesUpdateInput = {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.zone !== undefined && { zone: dto.zone }),
      // El lugar guardado es de su zona: en otra, entra por número.
      ...(dto.zone !== undefined &&
        tableZoneKey(dto.zone) !== tableZoneKey(current.zone) && {
          sort_order: null,
        }),
      ...(dto.capacity !== undefined && { capacity: dto.capacity }),
      ...(dto.status !== undefined && { status: dto.status }),
      ...(dto.pos_x !== undefined && { pos_x: dto.pos_x }),
      ...(dto.pos_y !== undefined && { pos_y: dto.pos_y }),
      updated_at: new Date(),
    };

    try {
      const updated = await this.prisma.$transaction(async (tx) => {
        const row = await tx.tables.update({ where: { id }, data });
        await this.syncTableWaiters(tx, id, dto.waiter_user_ids);
        return row;
      });

      this.emitTableEvent(storeId, 'table_status_changed', {
        table_id: updated.id,
        status: updated.status,
        name: updated.name,
        zone: updated.zone,
      });

      return updated;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new VendixHttpException(ErrorCodes.TABLE_DUP_NAME);
      }
      throw error;
    }
  }

  /**
   * QUI-1387 — guarda la posición de varias mesas en UNA transacción: todas o
   * ninguna. Si alguna no es de esta tienda (o ya no existe) no se mueve nada.
   */
  async updatePositions(
    dto: UpdateTablePositionsDto,
  ): Promise<{ count: number }> {
    const storeId = this.requireStoreId();
    // Orden fijo: dos guardados simultáneos no se bloquean entre sí.
    const positions = [...dto.positions].sort((a, b) => a.id - b.id);
    const ids = positions.map((p) => p.id);

    const owned = await this.prisma.tables.count({
      where: { id: { in: ids }, store_id: storeId },
    });
    if (owned !== ids.length) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const now = new Date();
        for (const { id, pos_x, pos_y } of positions) {
          const { count } = await tx.tables.updateMany({
            where: { id, store_id: storeId },
            data: { pos_x, pos_y, updated_at: now },
          });
          // Borrada mientras se guardaba: deshace el lote completo.
          if (count !== 1) {
            throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
          }
        }
      },
      { timeout: 20_000 },
    );

    this.emitTableEvent(storeId, 'table_updated', { table_ids: ids });
    return { count: ids.length };
  }

  /**
   * Hard delete is allowed for tables with NO sessions at all (the
   * unique-floor (store_id, name) is freed). For tables that already
   * accumulated session history, the operator should mark the row
   * inactive via `update({ status: 'cleaning' })` and create a new
   * replacement — the audit trail of who sat at the table is preserved.
   */
  async remove(id: number) {
    const storeId = this.requireStoreId();
    await this.getById(id);
    const sessions = await this.prisma.table_sessions.count({
      where: { table_id: id },
    });
    if (sessions > 0) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_INVALID_STATUS,
        'La mesa tiene sesiones registradas; márcala como inactiva en lugar de eliminarla',
      );
    }
    await this.prisma.tables.delete({ where: { id } });

    this.emitTableEvent(storeId, 'table_deleted', { table_id: id });

    return { deleted: true };
  }

  // -------------------------------------------------------------- floor map
  /**
   * One-shot projection for the floor-map view. Each table includes
   * its active (open) session, if any, and a derived
   * `effective_status` — `occupied` if a session is open, else the
   * table's persisted `status`.
   */
  /**
   * QUI-1316 — etiqueta de la cuenta: el alias gana (la mesa se abrió con un
   * nombre de referencia) y si no, el nombre del cliente registrado. Cliente y
   * alias son excluyentes en la orden (CHECK `orders_customer_xor_alias`).
   */
  private static accountLabel(
    order:
      | {
          customer_alias: string | null;
          users: { first_name: string | null; last_name: string | null } | null;
        }
      | null
      | undefined,
  ): string | null {
    const alias = order?.customer_alias?.trim();
    if (alias) return alias;
    const name = [order?.users?.first_name, order?.users?.last_name]
      .map((part) => part?.trim())
      .filter(Boolean)
      .join(' ');
    return name || null;
  }

  /**
   * Próximas reservas por mesa (pending o confirmed). `bookings.date` es solo
   * fecha, en el día de la tienda: con el día UTC, desde las 7 p. m. de
   * Colombia se perdían las reservas de esa noche.
   */
  private async upcomingTableBookings(storeId: number, tableIds?: number[]) {
    const timezone = await resolveStoreTimezoneOrDefault(this.prisma, storeId, (error) =>
      this.logger.warn(
        `No se pudo leer la zona horaria de la tienda ${storeId}: ${(error as Error)?.message}`,
      ),
    );
    return this.prisma.bookings.findMany({
      where: {
        table_id: tableIds ? { in: tableIds } : { not: null },
        status: { in: ['pending', 'confirmed'] },
        date: { gte: new Date(localDateString(new Date(), timezone)) },
      },
      orderBy: [{ date: 'asc' }, { start_time: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        table_id: true,
        booking_number: true,
        date: true,
        start_time: true,
        end_time: true,
        status: true,
        customer: {
          select: { id: true, first_name: true, last_name: true, phone: true },
        },
        product: { select: { id: true, name: true } },
      },
    });
  }

  /**
   * `tableIds` limita la lectura a esas mesas: con un aviso en vivo la pantalla
   * pide solo la que cambió. Cada fila sale igual que en el plano completo.
   */
  async floorMap(tableIds?: number[]): Promise<FloorMapTable[]> {
    const storeId = this.requireStoreId();

    // Fetch all tables (no pagination — the floor view shows the whole
    // floor). Operators with >500 tables can add a `?zone=` filter later.
    // Every read is store-scoped on its own, so they run together.
    const [rows, sessions, accountLines, bookings] = await Promise.all([
      this.prisma.tables.findMany({
        ...(tableIds ? { where: { id: { in: tableIds } } } : {}),
        include: TABLE_WAITERS_INCLUDE,
      }),
      // Active sessions: closed_at IS NULL.
      this.prisma.table_sessions.findMany({
        where: {
          ...(tableIds ? { table_id: { in: tableIds } } : {}),
          closed_at: null,
        },
        orderBy: { opened_at: 'desc' },
        include: {
          opener: { select: { id: true, first_name: true, last_name: true } },
          // QUI-1316 / QUI-1326 — a quién pertenece la cuenta y cómo va.
          order: { select: TABLE_ACCOUNT_ORDER_SELECT },
        },
      }),
      this.prisma.$queryRaw<TableAccountLineGroup[]>(
        tableAccountLinesQuery(storeId, tableIds),
      ),
      this.upcomingTableBookings(storeId, tableIds),
    ]);
    const tables = sortTables(rows);

    // Latest open session per table (if more than one — should never
    // happen given the service's invariants, but defensive).
    const activeByTable = new Map<number, (typeof sessions)[number]>();
    for (const s of sessions) {
      if (!activeByTable.has(s.table_id)) {
        activeByTable.set(s.table_id, s);
      }
    }

    const linesBySession = new Map<number, TableAccountLineGroup[]>();
    for (const line of accountLines) {
      const arr = linesBySession.get(line.session_id) ?? [];
      arr.push(line);
      linesBySession.set(line.session_id, arr);
    }

    const bookingsByTable = new Map<number, typeof bookings>();
    for (const b of bookings) {
      const arr = bookingsByTable.get(b.table_id!) ?? [];
      arr.push(b);
      bookingsByTable.set(b.table_id!, arr);
    }

    // ADR-10: cocina lee el plano (`store:tables:read`) pero nunca montos.
    const includeMoney = !RequestContextService.getRoles().includes('kitchen');

    return tables.map((row): FloorMapTable => {
      // El cliente con scope devuelve `any`: sin este tipo, el resto de la
      // desestructuración pierde los campos de la mesa.
      const { table_waiters, ...t } = row as FloorMapTable & {
        table_waiters?: Array<{ user_id: number }>;
      };
      const active = activeByTable.get(t.id) ?? null;
      return {
        ...t,
        waiter_user_ids: toWaiterUserIds(table_waiters),
        active_session: active
          ? {
              id: active.id,
              order_id: active.order_id,
              opened_by: active.opened_by,
              waiter: active.opener
                ? {
                    id: active.opener.id,
                    first_name: active.opener.first_name,
                    last_name: active.opener.last_name,
                  }
                : null,
              opened_at: active.opened_at,
              paid_at: active.paid_at,
              closed_at: active.closed_at,
              guest_count: active.guest_count,
              customer_label: TablesService.accountLabel(active.order),
              account: active.order
                ? buildTableAccountSummary(
                    active.order,
                    linesBySession.get(active.id) ?? [],
                    { includeMoney },
                  )
                : null,
            }
          : null,
        effective_status: active ? 'occupied' : (t.status as TableStatus),
        pending_bookings: (bookingsByTable.get(t.id) ?? []).map((b) => ({
          id: b.id,
          booking_number: b.booking_number,
          date: b.date,
          start_time: b.start_time,
          end_time: b.end_time,
          status: b.status,
          customer: b.customer
            ? {
                id: b.customer.id,
                first_name: b.customer.first_name,
                last_name: b.customer.last_name,
                phone: b.customer.phone ?? null,
              }
            : null,
          product: b.product
            ? { id: b.product.id, name: b.product.name }
            : null,
        })),
      };
    });
  }
}
