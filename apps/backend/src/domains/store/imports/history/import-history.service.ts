import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { escapeLikePattern } from '../../../../common/utils/email.util';
import {
  localCivil,
  resolveStoreTimezoneOrDefault,
  zonedWallClockToUtc,
} from '../../../../common/utils/store-timezone.util';
import {
  BULK_UPLOAD_TYPE_PERMISSIONS,
  type BulkUploadType,
} from '../../bulk-uploads/bulk-upload-log.types';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { IMPORT_ENABLED_SCOPE } from '../contracts/import-decisions';
import {
  IMPORT_LEGACY_LOCK_TYPES,
  IMPORT_PERMISSIONS,
  IMPORT_UNDOABLE_STATUSES,
  importRunOffersUndo,
  type ImportRunStatus,
  type ImportTargetKey,
  isImportTargetKey,
} from '../contracts/imports-contract';
import type { ImportRunEntity } from '../common/import-run-entities.filter';
import { importRunAiTokens, importRunCountersOf } from '../progress/import-progress.event';
import {
  ImportRunAccessService,
  type StagingRequestContext,
} from '../staging/import-run-access.service';
import { STAGING_IGNORED_TABLE_STATUSES, isStagingTableReplaced } from '../staging/staging.types';
import type {
  ImportHistoryStatusGroup,
  ImportHistoryVia,
  QueryImportHistoryDto,
} from './dto/query-import-history.dto';

/** Read permission of the legacy history (`bulk-upload-logs.controller.ts`). */
export const BULK_UPLOADS_READ_PERMISSION = 'store:bulk_uploads:read';

/** Vex writes its loads in `bulk_upload_logs` with this session prefix. */
const VEX_SESSION_PREFIX = 'bi_';
/** The same prefix in a filter: Prisma sends it as a LIKE, where `_` is any character. */
const VEX_SESSION_FILTER = { startsWith: escapeLikePattern(VEX_SESSION_PREFIX) };

/** `import_runs.origin` of the imports started in the chat; the rest come from the screen. */
const VEX_ORIGIN = 'vex';

const legacyVia = (sessionId: string | null): 'vex' | 'template' =>
  sessionId?.startsWith(VEX_SESSION_PREFIX) ? 'vex' : 'template';

/**
 * Legacy types an import can block (the values of `IMPORT_LEGACY_LOCK_TYPES`)
 * → permission of that load. Who may write the type may know it is busy.
 */
export const IMPORT_LOCK_TYPE_PERMISSIONS: Readonly<Record<string, string>> = Object.fromEntries(
  [...new Set(Object.values(IMPORT_LEGACY_LOCK_TYPES).flatMap((types) => [...(types ?? [])]))]
    .sort()
    .map((type) => [type, BULK_UPLOAD_TYPE_PERMISSIONS[type as BulkUploadType]]),
);

/**
 * The same permissions, spelled out for `@Permissions`: the role-coverage guard
 * reads the decorators statically. The spec keeps both in step.
 */
export const IMPORT_LOCK_WRITE_PERMISSIONS = [
  'store:customers:create',
  'store:payroll:employees:bulk:upload',
  'store:inventory:adjustments:create',
  'store:products:create',
];

/** Module of a legacy load, in the importer's own keys, so one filter covers both. */
export const BULK_UPLOAD_TYPE_TARGETS: Readonly<Record<BulkUploadType, ImportTargetKey>> = {
  products: 'products',
  product_images: 'product_images_zip',
  employees: 'employees',
  inventory_adjustments: 'inventory_adjustments',
  customers: 'customers',
  bank_statements: 'bank_statement',
  purchase_orders: 'purchase_orders',
  memberships: 'memberships',
  customers_ai: 'customers',
  dispatch_notes: 'document_lines',
  suppliers: 'suppliers',
  menu_items: 'menu_items',
  recipes: 'recipes',
  services: 'services',
  service_stations: 'service_stations',
  journal_entries: 'journal_entries',
};

const STOCK_MOVEMENTS: ReadonlySet<string> = new Set(['initial_stock', 'stock_count', 'stock_adjustment']);

/** Statuses of a run before its load: its author can still discard it (§14.7). */
const DISCARDABLE_STATUSES: readonly string[] = ['uploaded', 'analyzing', 'needs_input', 'ready'];

const RUNS_BY_GROUP: Readonly<Record<ImportHistoryStatusGroup, Prisma.import_runsWhereInput>> = {
  draft: { status: { in: ['uploaded', 'analyzing', 'needs_input', 'ready'] } },
  running: { status: { in: ['queued', 'applying', 'reverting'] } },
  // An import closed with rows left to load reads «Cargada en parte» (§14.3).
  completed: {
    status: 'completed',
    OR: [{ close_reason: null }, { close_reason: { not: 'auto_closed' } }],
  },
  partial: { OR: [{ status: 'partial' }, { status: 'completed', close_reason: 'auto_closed' }] },
  failed: { status: 'failed' },
  discarded: { status: { in: ['cancelled', 'expired'] } },
  undone: { status: { in: ['reverted', 'partially_reverted'] } },
};

/** `null` = no legacy load is ever in that group. */
const LOGS_BY_GROUP: Readonly<Record<ImportHistoryStatusGroup, readonly string[] | null>> = {
  draft: null,
  running: ['queued', 'running'],
  completed: ['completed'],
  partial: ['partial'],
  failed: ['failed'],
  discarded: null,
  undone: null,
};

export interface ImportHistoryModule {
  target: ImportTargetKey;
  count: number;
}

/** A load of the legacy paths that wrote rows, by the fingerprint of its file. */
export interface ImportLegacyLoad {
  file_hash: string;
  via: Exclude<ImportHistoryVia, 'importer'>;
  loaded_at: Date;
}

/** What a row lets its viewer do. */
export type ImportHistoryActionId = 'discard' | 'revert';

export interface ImportHistoryRow {
  /** Stable identity of the row across both sources. */
  key: string;
  via: ImportHistoryVia;
  /** «#124»; `null` in the loads that never had a number. */
  number: number | null;
  /** Only in rows of the importer. */
  public_id: string | null;
  /** Only in legacy rows: id of `GET store/bulk-uploads/:id`. */
  log_id: number | null;
  created_at: string;
  user_name: string | null;
  is_me: boolean;
  files: { name: string; chat_attachment: 'deleted' | 'linked' | null }[];
  modules: ImportHistoryModule[];
  /** Share of the store's month used by this import; `null` without AI. */
  ai_percent: number | null;
  status: string;
  needs_input_reason: string | null;
  close_reason: string | null;
  can_open: boolean;
  available_actions: ImportHistoryActionId[];
}

export interface ImportHistoryStats {
  imports: number;
  records: number;
  /** `null` while no AI is on in this delivery, or without a readable balance. */
  ai_percent: number | null;
  /** `null` while the undo is off in this delivery. */
  undoable: number | null;
}

export interface ImportHistoryPage {
  data: ImportHistoryRow[];
  total: number;
  page: number;
  limit: number;
  stats: ImportHistoryStats;
}

/** The import that created a record («Creado por la importación #12»). */
export interface ImportOrigin {
  public_id: string;
  number: number;
}

export interface ImportActiveLock {
  lock_type: string;
  status: Extract<ImportRunStatus, 'applying' | 'reverting'>;
  /** Only when the viewer may open that import. */
  public_id?: string;
}

interface Viewer {
  ctx: StagingRequestContext;
  /** Runs: own (`:use`), everyone's (`:read`) or none. */
  runs: 'own' | 'all' | 'none';
  logs: boolean;
  openLogs: boolean;
  uses: boolean;
  can: (permission: string) => boolean;
}

interface HistoryKey {
  source: 'run' | 'log';
  id: number;
  at: number;
}

const USER_SELECT = {
  select: { first_name: true, last_name: true, username: true },
} as const;

const RUN_SELECT = {
  id: true,
  public_id: true,
  number: true,
  origin: true,
  user_id: true,
  status: true,
  needs_input_reason: true,
  close_reason: true,
  completed_at: true,
  undo_until: true,
  counters: true,
  ai_usage: true,
  created_at: true,
  user: USER_SELECT,
  sources: { select: { file_name: true, chat_attachment_kept: true }, orderBy: { id: 'asc' } },
  tables: { select: { target_key: true, status: true, row_count: true, decided_by: true }, orderBy: { id: 'asc' } },
} satisfies Prisma.import_runsSelect;

const LOG_SELECT = {
  id: true,
  user_id: true,
  upload_type: true,
  file_name: true,
  session_id: true,
  total_rows: true,
  status: true,
  created_at: true,
  user: USER_SELECT,
} satisfies Prisma.bulk_upload_logsSelect;

type RunRow = Prisma.import_runsGetPayload<{ select: typeof RUN_SELECT }>;
type LogRow = Prisma.bulk_upload_logsGetPayload<{ select: typeof LOG_SELECT }>;

function displayName(
  user: { first_name?: string | null; last_name?: string | null; username?: string | null } | null,
): string | null {
  if (!user) return null;
  return `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() || user.username || null;
}

/** Movements chosen per column (`column_map[].movement`), e.g. the stock of a Products table. */
function columnMovements(columnMap: unknown): string[] {
  if (!Array.isArray(columnMap)) return [];
  return columnMap
    .map((entry) => (entry as { movement?: unknown } | null)?.movement)
    .filter((movement): movement is string => typeof movement === 'string');
}

/** A table that counts: neither left out nor replaced by a corrected file. */
const loads = (table: { status: string; decided_by: unknown }): boolean =>
  !STAGING_IGNORED_TABLE_STATUSES.includes(table.status) && !isStagingTableReplaced(table);

/** Newest first; the ties are stable so a row never repeats nor skips a page. */
const newestFirst = (a: HistoryKey, b: HistoryKey): number =>
  b.at - a.at || a.source.localeCompare(b.source) || b.id - a.id;

/** Some reader of this delivery uses AI (`IMPORT_ENABLED_SCOPE`, §16.1). */
const aiEnabled = (): boolean =>
  IMPORT_ENABLED_SCOPE.classifier ||
  IMPORT_ENABLED_SCOPE.free_text ||
  IMPORT_ENABLED_SCOPE.formats.some((ext) => ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'heic'].includes(ext));

/**
 * The one history of the store (§2.6, §14.7): the imports (`import_runs`) and
 * the loads of the legacy paths (`bulk_upload_logs`, READ-ONLY; that module
 * does not change). Both models are scoped to the store of the request by
 * `StorePrismaService`; no method takes a `store_id`.
 *
 * Who sees what: `store:imports:use` its own imports; `store:imports:read`
 * also everyone else's; the legacy rows with `store:bulk_uploads:read` or
 * `store:imports:read`, and their detail only with the former.
 */
@Injectable()
export class ImportHistoryService {
  private readonly logger = new Logger(ImportHistoryService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly pool: AiPoolService,
  ) {}

  async list(query: QueryImportHistoryDto): Promise<ImportHistoryPage> {
    const viewer = this.viewer();
    if (viewer.runs === 'none' && !viewer.logs) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const runs = this.runsWhere(query, viewer);
    const logs = this.logsWhere(query, viewer);

    // The page is somewhere in the newest `page × limit` rows of each source.
    const take = page * limit;
    const [runKeys, logKeys, runTotal, logTotal, stats] = await Promise.all([
      runs ? this.runKeys(runs, take) : [],
      logs ? this.logKeys(logs, take) : [],
      runs ? this.prisma.import_runs.count({ where: runs }) : 0,
      logs ? this.prisma.bulk_upload_logs.count({ where: logs }) : 0,
      this.stats(viewer),
    ]);
    const keys = [...runKeys, ...logKeys].sort(newestFirst).slice(take - limit, take);
    const idsOf = (source: HistoryKey['source']) => keys.filter((k) => k.source === source).map((k) => k.id);

    const [runRows, logRows] = await Promise.all([this.runsById(idsOf('run')), this.logsById(idsOf('log'))]);
    const cap = runRows.some((r) => importRunAiTokens(r.counters, r.ai_usage) > 0)
      ? await this.monthCap(viewer.ctx.store_id)
      : null;
    const rows = new Map<string, ImportHistoryRow>();
    for (const run of runRows) rows.set(`run:${run.id}`, this.runView(run, viewer, cap));
    for (const log of logRows) rows.set(`log:${log.id}`, this.logView(log, viewer));

    return {
      data: keys.flatMap((k) => rows.get(`${k.source}:${k.id}`) ?? []),
      total: runTotal + logTotal,
      page,
      limit,
      stats,
    };
  }

  /**
   * What an import keeps busy right now (C5 point 6): one entry per legacy
   * type, for `store:imports:use` or for who may write THAT type. Nothing else
   * of the import leaves; `public_id` only when the viewer may open it.
   */
  async active(): Promise<ImportActiveLock[]> {
    const viewer = this.viewer();
    const visible = Object.keys(IMPORT_LOCK_TYPE_PERMISSIONS).filter(
      (type) => viewer.uses || viewer.can(IMPORT_LOCK_TYPE_PERMISSIONS[type]),
    );
    if (visible.length === 0) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);

    const runs = await this.prisma.import_runs.findMany({
      where: { status: { in: ['applying', 'reverting'] } },
      orderBy: { id: 'asc' },
      select: {
        public_id: true,
        user_id: true,
        status: true,
        tables: { select: { target_key: true, movement: true, status: true, column_map: true, decided_by: true } },
      },
    });
    return runs.flatMap((run) => {
      const opens = viewer.runs === 'all' || (viewer.runs === 'own' && run.user_id === viewer.ctx.user_id);
      return this.lockTypesOf(run.tables)
        .filter((type) => visible.includes(type))
        .map((type) => ({
          lock_type: type,
          status: run.status as ImportActiveLock['status'],
          ...(opens ? { public_id: run.public_id } : {}),
        }));
    });
  }

  /**
   * SP17: the import that created this record, while its `created` item is not
   * undone; `null` for a record made by hand, by another path or of another
   * store. Only for `store:imports:read`: it names an import of anyone.
   */
  async originOf(entity: ImportRunEntity, entityId: number): Promise<ImportOrigin | null> {
    if (this.viewer().runs !== 'all') throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    const item = await this.prisma.import_run_items.findFirst({
      where: { entity, entity_id: entityId, action: 'created', revert_status: { not: 'reverted' } },
      orderBy: { id: 'desc' },
      select: { run: { select: { public_id: true, number: true } } },
    });
    return item ? { public_id: item.run.public_id, number: item.run.number } : null;
  }

  /**
   * C4: the last load of the legacy paths that wrote rows of each of these
   * files (`file_hash` = `import_sources.content_fingerprint`), whatever its
   * module. It says when and by which path, never whose nor what, so it asks
   * for no permission of the history.
   */
  async legacyLoadsOf(fingerprints: readonly string[], before: Date | null = null): Promise<ImportLegacyLoad[]> {
    if (fingerprints.length === 0) return [];
    const rows = await this.prisma.bulk_upload_logs.findMany({
      where: {
        file_hash: { in: [...fingerprints] },
        successful_rows: { gt: 0 },
        ...(before ? { created_at: { lt: before } } : {}),
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      distinct: ['file_hash'],
      select: { file_hash: true, session_id: true, created_at: true },
    });
    return rows.map((r) => ({ file_hash: r.file_hash, via: legacyVia(r.session_id), loaded_at: r.created_at }));
  }

  // ─── Who is looking ───────────────────────────────────────────────────────

  private viewer(): Viewer {
    const ctx = this.access.context();
    const can = (permission: string) => !!ctx.is_super_admin || (ctx.permissions ?? []).includes(permission);
    const readsAll = can(IMPORT_PERMISSIONS.read);
    const uses = can(IMPORT_PERMISSIONS.use);
    const openLogs = can(BULK_UPLOADS_READ_PERMISSION);
    return {
      ctx,
      can,
      uses,
      openLogs,
      runs: readsAll ? 'all' : uses ? 'own' : 'none',
      logs: openLogs || readsAll,
    };
  }

  /** Imports this person may see, before any filter; `null` = none. */
  private visibleRuns(viewer: Viewer): Prisma.import_runsWhereInput | null {
    if (viewer.runs === 'none') return null;
    return viewer.runs === 'all' ? {} : { user_id: viewer.ctx.user_id };
  }

  // ─── Filters ──────────────────────────────────────────────────────────────

  private runsWhere(query: QueryImportHistoryDto, viewer: Viewer): Prisma.import_runsWhereInput | null {
    const visible = this.visibleRuns(viewer);
    if (!visible || query.via === 'template') return null;
    const and: Prisma.import_runsWhereInput[] = [visible];
    if (query.via) and.push({ origin: query.via === 'vex' ? VEX_ORIGIN : { not: VEX_ORIGIN } });
    if (query.status) and.push(RUNS_BY_GROUP[query.status]);
    if (query.module) {
      and.push({
        tables: { some: { target_key: query.module, status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] } } },
      });
    }
    const search = query.search?.trim();
    if (search) and.push({ sources: { some: { file_name: { contains: escapeLikePattern(search), mode: 'insensitive' } } } });
    return { AND: and };
  }

  private logsWhere(query: QueryImportHistoryDto, viewer: Viewer): Prisma.bulk_upload_logsWhereInput | null {
    if (!viewer.logs || query.via === 'importer') return null;
    const and: Prisma.bulk_upload_logsWhereInput[] = [];
    if (query.via === 'vex') and.push({ session_id: VEX_SESSION_FILTER });
    if (query.via === 'template') {
      // `NOT` alone drops the loads without a session (NULL).
      and.push({ OR: [{ session_id: null }, { NOT: { session_id: VEX_SESSION_FILTER } }] });
    }
    if (query.status) {
      const statuses = LOGS_BY_GROUP[query.status];
      if (!statuses) return null;
      and.push({ status: { in: [...statuses] } });
    }
    if (query.module) {
      const types = Object.entries(BULK_UPLOAD_TYPE_TARGETS)
        .filter(([, target]) => target === query.module)
        .map(([type]) => type);
      if (types.length === 0) return null;
      and.push({ upload_type: { in: types } });
    }
    const search = query.search?.trim();
    if (search) and.push({ file_name: { contains: escapeLikePattern(search), mode: 'insensitive' } });
    return { AND: and };
  }

  // ─── Reads ────────────────────────────────────────────────────────────────

  private async runKeys(where: Prisma.import_runsWhereInput, take: number): Promise<HistoryKey[]> {
    const rows = await this.prisma.import_runs.findMany({
      where,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take,
      select: { id: true, created_at: true },
    });
    return rows.map((r) => ({ source: 'run' as const, id: r.id, at: r.created_at.getTime() }));
  }

  private async logKeys(where: Prisma.bulk_upload_logsWhereInput, take: number): Promise<HistoryKey[]> {
    const rows = await this.prisma.bulk_upload_logs.findMany({
      where,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take,
      select: { id: true, created_at: true },
    });
    return rows.map((r) => ({ source: 'log' as const, id: r.id, at: r.created_at.getTime() }));
  }

  private async runsById(ids: number[]): Promise<RunRow[]> {
    if (ids.length === 0) return [];
    return this.prisma.import_runs.findMany({ where: { id: { in: ids } }, select: RUN_SELECT });
  }

  private async logsById(ids: number[]): Promise<LogRow[]> {
    if (ids.length === 0) return [];
    return this.prisma.bulk_upload_logs.findMany({ where: { id: { in: ids } }, select: LOG_SELECT });
  }

  /** Calendar month of the STORE, over the rows this person sees, without filters. */
  private async stats(viewer: Viewer): Promise<ImportHistoryStats> {
    const storeId = viewer.ctx.store_id;
    const now = new Date();
    const tz = await resolveStoreTimezoneOrDefault(this.prisma, storeId, (error) =>
      this.logger.warn(`IMPORT_HISTORY_TIMEZONE_UNREADABLE store=${storeId}: ${(error as Error)?.message ?? error}`),
    );
    const { year, month } = localCivil(now, tz);
    const since = zonedWallClockToUtc(year, month, 1, 0, 0, 0, 0, tz);
    const visible = this.visibleRuns(viewer);

    const [runs, logs, undoable] = await Promise.all([
      visible
        ? this.prisma.import_runs.findMany({
            where: { AND: [visible, { created_at: { gte: since } }] },
            select: { counters: true, ai_usage: true },
          })
        : [],
      viewer.logs
        ? this.prisma.bulk_upload_logs.aggregate({
            where: { created_at: { gte: since } },
            _count: { _all: true },
            _sum: { successful_rows: true },
          })
        : null,
      IMPORT_ENABLED_SCOPE.undo && visible && viewer.can(IMPORT_PERMISSIONS.revert)
        ? this.prisma.import_runs.findMany({
            where: { AND: [visible, { status: { in: [...IMPORT_UNDOABLE_STATUSES] }, undo_until: { gt: now } }] },
            select: { user_id: true, status: true, undo_until: true, counters: true, ai_usage: true },
          })
        : null,
    ]);

    let records = logs?._sum.successful_rows ?? 0;
    let tokens = 0;
    for (const run of runs) {
      const counters = importRunCountersOf(run.counters, run.ai_usage);
      records += counters.created + counters.updated;
      tokens += counters.ai_tokens;
    }
    return {
      imports: runs.length + (logs?._count._all ?? 0),
      records,
      ai_percent: aiEnabled() && visible ? this.percent(tokens, await this.monthCap(storeId)) : null,
      // The same ones that show the action on their row.
      undoable: undoable && undoable.filter((run) => this.canUndo(run, viewer, run.user_id === viewer.ctx.user_id)).length,
    };
  }

  /** Tokens of the plan's month; `null` when the plan has none or it cannot be read. */
  private async monthCap(storeId: number): Promise<number | null> {
    try {
      const status = await this.pool.getStatus(storeId);
      const cap = status?.windows.find((w) => w.key === 'month')?.tokens_cap ?? 0;
      return cap > 0 ? cap : null;
    } catch (error) {
      this.logger.warn(`IMPORT_HISTORY_POOL_UNREADABLE store=${storeId}: ${(error as Error)?.message ?? error}`);
      return null;
    }
  }

  private percent(tokens: number, cap: number | null): number | null {
    return cap === null ? null : Math.round((tokens / cap) * 10_000) / 100;
  }

  // ─── Rows ─────────────────────────────────────────────────────────────────

  private runView(run: RunRow, viewer: Viewer, cap: number | null): ImportHistoryRow {
    const isMe = run.user_id === viewer.ctx.user_id;
    const tokens = importRunAiTokens(run.counters, run.ai_usage);
    // Same rule as the author-only cancel endpoint; a continuation already wrote.
    const canDiscard =
      isMe && viewer.uses && run.completed_at === null && DISCARDABLE_STATUSES.includes(run.status);
    return {
      key: `import:${run.public_id}`,
      via: run.origin === VEX_ORIGIN ? 'vex' : 'importer',
      number: run.number,
      public_id: run.public_id,
      log_id: null,
      created_at: run.created_at.toISOString(),
      user_name: displayName(run.user),
      is_me: isMe,
      files: run.sources.map((s) => ({
        name: s.file_name,
        chat_attachment:
          s.chat_attachment_kept === 'deleted' || s.chat_attachment_kept === 'linked' ? s.chat_attachment_kept : null,
      })),
      modules: this.modulesOf(run.tables),
      ai_percent: tokens > 0 ? this.percent(tokens, cap) : null,
      status: run.status,
      needs_input_reason: run.needs_input_reason,
      close_reason: run.close_reason,
      can_open: true,
      available_actions: [
        ...(canDiscard ? (['discard'] as const) : []),
        ...(this.canUndo(run, viewer, isMe) ? (['revert'] as const) : []),
      ],
    };
  }

  /**
   * Same rules as the door of `POST …/revert` (§11.1). The dialog then checks
   * the permission of each module and whether something is left.
   */
  private canUndo(
    run: Pick<RunRow, 'status' | 'undo_until' | 'counters' | 'ai_usage'>,
    viewer: Viewer,
    isMe: boolean,
  ): boolean {
    if (!IMPORT_ENABLED_SCOPE.undo) return false;
    const { created, updated } = importRunCountersOf(run.counters, run.ai_usage);
    const { status, undo_until } = run;
    return importRunOffersUndo({ status, undo_until, created, updated, is_author: isMe }, viewer.can, new Date());
  }

  private logView(log: LogRow, viewer: Viewer): ImportHistoryRow {
    const target = BULK_UPLOAD_TYPE_TARGETS[log.upload_type as BulkUploadType];
    return {
      key: `log:${log.id}`,
      via: legacyVia(log.session_id),
      number: null,
      public_id: null,
      log_id: log.id,
      created_at: log.created_at.toISOString(),
      user_name: displayName(log.user),
      is_me: log.user_id === viewer.ctx.user_id,
      files: [{ name: log.file_name, chat_attachment: null }],
      modules: target ? [{ target, count: log.total_rows }] : [],
      ai_percent: null,
      status: log.status,
      needs_input_reason: null,
      close_reason: null,
      can_open: viewer.openLogs,
      available_actions: [],
    };
  }

  /** «Productos 412 · Clientes 30»: rows per module, without the tables that do not load. */
  private modulesOf(tables: RunRow['tables']): ImportHistoryModule[] {
    const counts = new Map<ImportTargetKey, number>();
    for (const t of tables) {
      if (!isImportTargetKey(t.target_key) || !loads(t)) continue;
      counts.set(t.target_key, (counts.get(t.target_key) ?? 0) + t.row_count);
    }
    return [...counts].map(([target, count]) => ({ target, count }));
  }

  /** Same rule as the load (`ImportApplyRunner.lockPlans`): stock also takes its own types. */
  private lockTypesOf(
    tables: { target_key: string | null; movement: string | null; status: string; column_map: unknown; decided_by: unknown }[],
  ): string[] {
    const types = new Set<string>();
    const add = (target: ImportTargetKey) =>
      (IMPORT_LEGACY_LOCK_TYPES[target] ?? []).forEach((type) => types.add(type));
    for (const t of tables) {
      if (!isImportTargetKey(t.target_key) || !loads(t)) continue;
      add(t.target_key);
      if ([t.movement, ...columnMovements(t.column_map)].some((m) => m !== null && STOCK_MOVEMENTS.has(m))) {
        add('inventory_adjustments');
      }
    }
    return [...types].sort();
  }
}
