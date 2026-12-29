import { gunzipSync } from 'node:zlib';
import { Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_DEFERRED_LABELS, IMPORT_UNSUPPORTED_LABELS } from '../classify/cascade/target-labels';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_ROW_OUTCOMES, type ImportRowOutcome } from '../contracts/imports-contract';
import { importOutcomeReasonText, importRowIssueText } from '../outcomes/import-row-outcomes.labels';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import type { ImportArchiveFilterDto, ImportArchiveState, QueryImportArchivesDto, SearchImportArchiveEntriesDto } from './dto/import-archive.dto';
import { importArchiveSecret, importDocumentHmac } from './import-archive-index';
import { importArchivePayrollPermissions, type ImportArchiveTable, type ImportArchiveTargetCard } from './import-archive-payroll';
import { importArchiveChunkKey } from './import-archive-writer.service';
import { IMPORT_ARCHIVE_NOT_FULLY_READ, IMPORT_ARCHIVE_ORIGINAL_KEY } from './import-archive.repository';

/** `audit_logs` of the historical archive (§18.2): the same resource as the original of an import. */
const AUDIT_RESOURCE = 'import_run';
export const IMPORT_ARCHIVE_AUDIT_ACTIONS = {
  row_viewed: 'import.archive_row_viewed',
  searched: 'import.archive_searched',
  export_requested: 'import.archive_export_requested',
  export_downloaded: 'import.archive_export_downloaded',
} as const;

const SET_NOT_FOUND_TEXT = 'No encontramos esos datos.';
const ROW_NOT_FOUND_TEXT = 'No encontramos esa fila.';
const ROWS_LOST_TEXT = 'No encontramos el contenido de estas filas. Ya avisamos a soporte.';
const ROWS_UNREADABLE_TEXT = 'No pudimos leer estas filas. Intenta de nuevo en un momento.';
const PAYROLL_TEXT = 'Estos datos son de empleados o de nómina. Para verlos necesitas permiso para ver Nómina.';
const SEARCH_OFF_TEXT = 'La búsqueda por documento no está disponible en este momento. Ya avisamos a soporte.';

/** Clear text of what a row did; the state says where it is now. */
const OUTCOME_TEXTS: Readonly<Record<ImportRowOutcome, string>> = {
  created: 'Se creó.',
  updated: 'Se actualizó.',
  unchanged: 'Ya estaba igual: no se cambió nada.',
  existing: 'Ya existía y se dejó como estaba.',
  excluded: 'Se dejó por fuera.',
  error: 'Tenía un error y no se cargó.',
  pending: 'No se alcanzó a cargar.',
  out_of_scope: 'Todavía no se carga aquí.',
  discarded: 'No traía datos para cargar.',
};
/** `unchanged` with no record: it was the same, or the person left it out. Only that is known. */
const NOTHING_DONE_TEXT = 'No cambió nada en Vendix: ya estaba igual o se dejó por fuera.';
const FOLDED_TEXT = 'Quedó en un mismo registro con otras filas del archivo.';
const RESULT_GONE_TEXT = 'Ya no tenemos el detalle de lo que pasó con esta fila.';

/**
 * Whether the state of the rows is the last word. `updating`: the results of
 * the import, of its undo or of a retry are still being taken to the rows.
 * `late`: that failed and it is tried again, nobody knows when.
 */
export type ImportArchiveStanding = 'settled' | 'updating' | 'late';
type Unsettled = Exclude<ImportArchiveStanding, 'settled'>;

const UNSETTLED_STATE_TEXTS: Readonly<Record<Unsettled, string>> = { updating: 'Actualizando', late: 'Aún no está listo' };
const UNSETTLED_DETAIL_TEXTS: Readonly<Record<Unsettled, string>> = {
  updating: 'Estamos actualizando lo que pasó con esta fila.',
  late: 'Lo que pasó con esta fila aún no está listo.',
};
const UNSETTLED_FILTER_TEXTS: Readonly<Record<Unsettled, string>> = {
  updating: 'Estamos actualizando el estado de estas filas: a esta búsqueda le pueden faltar o sobrar resultados.',
  late: 'El estado de estas filas aún no está listo: a esta búsqueda le pueden faltar o sobrar resultados.',
};
const NOT_FULLY_READ_TEXT = 'El archivo no se leyó completo. Consúltalo en su original.';

const STATE_TEXTS: Readonly<Record<ImportArchiveState, string>> = {
  loaded: 'Cargada',
  reverted: 'Carga deshecha',
  erased: 'Dato eliminado a solicitud',
  archive_only: 'Solo consulta',
};

/** Results of a row that has a record in the store because of its import: `loaded`, or `reverted` once undone. */
const KEPT_OUTCOMES: readonly ImportRowOutcome[] = ['created', 'updated', 'unchanged'];

const MAX_INT = 2_147_483_647;
const idOf = (text: string): number => (/^\d{1,10}$/.test(text) && Number(text) <= MAX_INT ? Number(text) : 0);

const SET_SELECT = {
  id: true,
  source_id: true,
  table_key: true,
  kind: true,
  source_system: true,
  name: true,
  columns: true,
  row_count: true,
  status: true,
  created_at: true,
  run: {
    select: {
      id: true,
      public_id: true,
      number: true,
      user_id: true,
      store_id: true,
      organization_id: true,
      status: true,
      completed_at: true,
    },
  },
  source: { select: { id: true, file_name: true, sha256: true, archived_at: true, archive_deleted_at: true } },
} as const satisfies Prisma.import_archivesSelect;

/** One table kept from an import, with the import and the file it came from. */
export type ImportArchiveSet = Prisma.import_archivesGetPayload<{ select: typeof SET_SELECT }>;

/** What narrows the rows, ready for the database: the document is already its HMAC. */
export interface ImportArchiveFilter {
  date_from?: string;
  date_to?: string;
  numbers?: string[];
  document_hmac?: string;
  total_min?: number;
  total_max?: number;
  state?: ImportArchiveState;
  reason?: string;
}

const ENTRY_SELECT = {
  row_number: true,
  chunk: true,
  entry_date: true,
  document_number: true,
  total: true,
  state: true,
  reason: true,
  entity: true,
  entity_id: true,
} as const satisfies Prisma.import_archive_entriesSelect;

export type ImportArchiveEntryRow = Prisma.import_archive_entriesGetPayload<{ select: typeof ENTRY_SELECT }>;

interface RowResult {
  row_number: number;
  outcome: ImportRowOutcome;
  failure_code: string | null;
  /** `unchanged` because another row of the same import made its record (the lines of an invoice). */
  folded: boolean;
}

interface FoundResult extends RowResult {
  run_id: number;
  entity: string | null;
  entity_id: number | null;
}

/** Whether the state of the row was taken from that result. */
function saysTheSame(entry: ImportArchiveEntryRow, result: FoundResult): boolean {
  const kept = KEPT_OUTCOMES.includes(result.outcome);
  if (entry.state === 'archive_only') return !kept && entry.reason === (result.failure_code ?? result.outcome);
  return kept && entry.entity === result.entity && entry.entity_id === result.entity_id;
}

export interface ImportArchiveSetView {
  id: number;
  kind: string;
  label: string;
  name: string;
  source_system: string | null;
  row_count: number;
  /** `complete`: whole. `writing`/`pending`: still being kept. `failed`: some of it is missing. */
  status: string;
  /** First and last date of its rows; `null` when they have none. */
  period: { from: string; to: string } | null;
  /** Absent when `missing_permissions` says it cannot be opened. */
  columns?: string[];
  import: { public_id: string; number: number; completed_at: string | null };
  original: { source_id: number; file_name: string; available: boolean };
  missing_permissions: string[];
}

export interface ImportArchiveEntryView {
  row_number: number;
  entry_date: string | null;
  document_number: string | null;
  total: string | null;
  state: string;
  /** `true`: `state` and `reason` may still change; `state_text` and `detail` say so. */
  provisional: boolean;
  state_text: string;
  /** Code of why it was not loaded or of its notice. */
  reason: string | null;
  /** What happened to it, in clear; also when it is not known any more. */
  detail: string;
  /** `null`: its result is not kept any more, it never had one or it is not final yet. */
  result: { outcome: ImportRowOutcome; with_other_rows: boolean } | null;
  /** Its record in Vendix. */
  entity: string | null;
  entity_id: number | null;
}

export interface ImportArchiveRowView extends ImportArchiveEntryView {
  archive_id: number;
  /** Page of the document it was read from. */
  page: number | null;
  /** Every column of the file, in its order; `[]` when only the original has it. */
  columns: { name: string; value: string }[];
  original: ImportArchiveSetView['original'] & { public_id: string };
}

/** One object of S3 (`import-archive-writer.service.ts`). */
export interface ImportArchiveChunk {
  columns: string[];
  rows: Map<number, { cells: string[]; page: number | null }>;
}

export function importArchiveLabel(kind: string): string {
  if (kind === 'document') return 'Documento';
  return (
    (IMPORT_UNSUPPORTED_LABELS as Readonly<Record<string, string>>)[kind] ??
    (IMPORT_DEFERRED_LABELS as Readonly<Record<string, string>>)[kind] ??
    'Sin identificar'
  );
}

/** Name of the column `at` of a row that has more cells than its chunk has names. */
export const importArchiveColumnName = (columns: readonly string[], at: number): string => columns[at] ?? `Columna ${at + 1}`;

const dayOf = (date: Date | null): string | null => (date ? date.toISOString().slice(0, 10) : null);
const columnNames = (columns: unknown): string[] =>
  (Array.isArray(columns) ? columns : []).flatMap((c) => (typeof (c as { name?: unknown })?.name === 'string' ? [(c as { name: string }).name] : []));

/**
 * Reads the historical archive (§18.2, u6-04; D21, S25, S20): the sets a store
 * keeps, their rows and each row whole, from its object in S3.
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero buscar una factura
 * de mi sistema anterior por su número, su fecha o el documento del cliente y
 * ver todas sus columnas, para responderle sin volver a pagar el otro programa.
 *
 * Who: `store:imports:archive:read`, over the imports the person may see (their
 * own, or everybody's with `store:imports:read`), and the read permission of
 * payroll for a set of employees or payroll, whichever import of the same file
 * recognized it. Nothing here writes, except the audit of each row somebody opens.
 */
@Injectable()
export class ImportArchiveQueryService {
  private readonly logger = new Logger(ImportArchiveQueryService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly s3: S3Service,
    private readonly audit: AuditService,
    @Optional() private readonly alerts?: PlatformAlertService,
  ) {}

  // ─── Sets ───────────────────────────────────────────────────────────────

  async sets(query: QueryImportArchivesDto): Promise<{ data: ImportArchiveSetView[]; total: number; page: number; limit: number }> {
    const ctx = this.access.context();
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.import_archivesWhereInput = {
      store_id: ctx.store_id,
      organization_id: ctx.organization_id,
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.source_system ? { source_system: query.source_system } : {}),
      // The rule of `ImportRunAccessService.visible`: without `store:imports:read`, only their own.
      ...(this.access.canOpen({ user_id: 0 }) ? {} : { run: { user_id: ctx.user_id } }),
    };
    const [sets, total] = await Promise.all([
      this.prisma.import_archives.findMany({ where, select: SET_SELECT, orderBy: { id: 'desc' }, skip: (page - 1) * limit, take: limit }) as Promise<ImportArchiveSet[]>,
      this.prisma.import_archives.count({ where }),
    ]);
    const [missing, periods] = await Promise.all([this.missingPermissions(sets), this.periods(sets.map((s) => s.id))]);
    return {
      data: sets.map((set) => {
        const locked = missing.get(set.id) ?? [];
        return {
          id: set.id,
          kind: set.kind,
          label: importArchiveLabel(set.kind),
          name: set.name,
          source_system: set.source_system,
          row_count: set.row_count,
          status: set.status,
          period: periods.get(set.id) ?? null,
          ...(locked.length ? {} : { columns: columnNames(set.columns) }),
          import: { public_id: set.run.public_id, number: set.run.number, completed_at: set.run.completed_at?.toISOString() ?? null },
          original: this.originalOf(set),
          missing_permissions: locked,
        };
      }),
      total,
      page,
      limit,
    };
  }

  /** A set of this store the person may open: 404 when they may not know of it, 403 when it asks for payroll. */
  async open(archiveId: string | number): Promise<ImportArchiveSet> {
    const ctx = this.access.context();
    const set = await this.find(idOf(String(archiveId)));
    if (!set || set.run.organization_id !== ctx.organization_id || !this.access.canOpen(set.run)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, SET_NOT_FOUND_TEXT);
    }
    const missing = (await this.missingPermissions([set])).get(set.id) ?? [];
    if (missing.length) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, PAYROLL_TEXT, {
        missing_permissions: missing.map((permission) => ({ permission })),
      });
    }
    return set;
  }

  /** A set of the store in the context, for a job: whoever asked for it was checked when they did. */
  async find(id: number): Promise<ImportArchiveSet | null> {
    if (id <= 0) return null;
    return (await this.prisma.import_archives.findFirst({
      where: { id, store_id: this.access.context().store_id },
      select: SET_SELECT,
    })) as ImportArchiveSet | null;
  }

  // ─── Rows ───────────────────────────────────────────────────────────────

  async entries(
    archiveId: string,
    query: SearchImportArchiveEntriesDto,
  ): Promise<{ data: ImportArchiveEntryView[]; next_cursor: string | null; total?: number; notice?: string }> {
    const set = await this.open(archiveId);
    const limit = query.limit ?? 50;
    const filter = this.filterOf(set, query);
    const after = query.cursor == null ? null : this.cursorOf(set, query.cursor);
    // Before the rows: what changes after this look only makes them newer.
    const standing = await this.standing(set);
    const [rows, total] = await Promise.all([
      this.page(set, filter, after ?? 0, limit + 1),
      after === null ? this.count(set, filter) : undefined,
    ]);
    const shown = rows.slice(0, limit);
    const data = await this.views(set, shown, standing);
    const filters = Object.keys(filter);
    // Once per search: which filters, never what was typed in them.
    if (after === null && filters.length) await this.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.searched, { filters });
    return {
      data,
      // By row of the file, which never changes: a page never repeats nor skips one, whatever is archived meanwhile.
      next_cursor: rows.length > limit ? Buffer.from(`${set.id}:${shown[shown.length - 1].row_number}`).toString('base64url') : null,
      ...(total === undefined ? {} : { total }),
      ...(standing !== 'settled' && (filter.state || filter.reason) ? { notice: UNSETTLED_FILTER_TEXTS[standing] } : {}),
    };
  }

  /** One row whole, as it came. Every look is audited. */
  async row(archiveId: string, rowNumber: string): Promise<ImportArchiveRowView> {
    const set = await this.open(archiveId);
    const standing = await this.standing(set);
    const entry = (await this.prisma.import_archive_entries.findFirst({
      where: { archive_id: set.id, store_id: set.run.store_id, row_number: idOf(rowNumber) },
      select: ENTRY_SELECT,
    })) as ImportArchiveEntryRow | null;
    if (!entry) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, ROW_NOT_FOUND_TEXT);
    const [view] = await this.views(set, [entry], standing);
    const kept = await this.contentOf(set, entry);
    await this.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.row_viewed, { row_number: entry.row_number });
    return {
      archive_id: set.id,
      ...view,
      page: kept?.page ?? null,
      columns: kept?.columns ?? [],
      original: { public_id: set.run.public_id, ...this.originalOf(set) },
    };
  }

  private async contentOf(set: ImportArchiveSet, entry: ImportArchiveEntryRow): Promise<{ page: number | null; columns: { name: string; value: string }[] } | null> {
    // The entry of a document that was not read whole is its original; an erased one shows nothing.
    if (entry.chunk === null || entry.state === 'erased') return null;
    const chunk = await this.readChunk(set, entry.chunk);
    const row = chunk.rows.get(entry.row_number);
    if (!row) throw this.unreadable(set, new Error(`row ${entry.row_number} is not in chunk ${entry.chunk} of archive ${set.id}`), true);
    return {
      page: row.page,
      columns: Array.from({ length: Math.max(chunk.columns.length, row.cells.length) }, (_, at) => ({
        name: importArchiveColumnName(chunk.columns, at),
        value: row.cells[at] ?? '',
      })),
    };
  }

  /** Rows past `after`, in the order of the file. */
  async page(set: ImportArchiveSet, filter: ImportArchiveFilter, after: number, take: number): Promise<ImportArchiveEntryRow[]> {
    const where = await this.whereOf(set, filter);
    return (await this.prisma.import_archive_entries.findMany({
      where: { AND: [where, { row_number: { gt: after } }] },
      select: ENTRY_SELECT,
      orderBy: { row_number: 'asc' },
      take,
    })) as ImportArchiveEntryRow[];
  }

  async count(set: ImportArchiveSet, filter: ImportArchiveFilter): Promise<number> {
    return this.prisma.import_archive_entries.count({ where: await this.whereOf(set, filter) });
  }

  /** The last object of a set: its header has every column, also the ones that only appear in a late row. */
  async lastChunk(set: ImportArchiveSet): Promise<number | null> {
    const { _max } = await this.prisma.import_archive_entries.aggregate({
      where: { archive_id: set.id, store_id: set.run.store_id },
      _max: { chunk: true },
    });
    return _max.chunk;
  }

  async readChunk(set: ImportArchiveSet, chunk: number): Promise<ImportArchiveChunk> {
    try {
      const body = await this.s3.downloadFile(importArchiveChunkKey(set.run, set.source_id, set.table_key, chunk));
      const [head, ...lines] = gunzipSync(body).toString('utf8').split('\n').filter((line) => line !== '');
      const rows = lines.map((line) => JSON.parse(line) as { n: number; c: string[]; p?: number });
      return {
        columns: (JSON.parse(head) as { columns: string[] }).columns,
        rows: new Map(rows.map(({ n, c, p }) => [n, { cells: c, page: p ?? null }])),
      };
    } catch (error) {
      throw this.unreadable(set, error, isS3NotFoundError(error));
    }
  }

  private unreadable(set: ImportArchiveSet, error: unknown, lost: boolean): VendixHttpException {
    const message = (error as Error)?.message ?? String(error);
    this.logger.error(`Archive ${set.id} of import run ${set.run.public_id} not read: ${message}`);
    this.tell(set, 'IMPORT_ARCHIVE_UNREADABLE', 'El importador no pudo leer filas del archivo histórico', message);
    return lost
      ? new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, ROWS_LOST_TEXT)
      : new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, ROWS_UNREADABLE_TEXT);
  }

  // ─── Filters ────────────────────────────────────────────────────────────

  filterOf(set: ImportArchiveSet, dto: ImportArchiveFilterDto): ImportArchiveFilter {
    const { date_from, date_to, total_min, total_max, state, reason } = dto;
    if (date_from && date_to && date_from > date_to) throw invalid('La fecha inicial es posterior a la final.');
    if (total_min !== undefined && total_max !== undefined && total_min > total_max) throw invalid('El total mínimo es mayor que el máximo.');
    const number = dto.number || undefined;
    const document = dto.document || undefined;
    return {
      ...(date_from ? { date_from } : {}),
      ...(date_to ? { date_to } : {}),
      // Exact, so it goes by the index: as it was typed, FV-1, fv-1 and Fv-1.
      ...(number ? { numbers: [...new Set([number, number.toUpperCase(), number.toLowerCase(), capitalized(number)])] } : {}),
      ...(document ? { document_hmac: this.hmacOf(set, document) } : {}),
      ...(total_min !== undefined ? { total_min } : {}),
      ...(total_max !== undefined ? { total_max } : {}),
      ...(state ? { state } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  private hmacOf(set: ImportArchiveSet, document: string): string {
    const secret = importArchiveSecret();
    if (!secret) {
      this.tell(set, 'IMPORT_ARCHIVE_SECRET_MISSING', 'Falta IMPORT_ARCHIVE_SECRET: no se puede buscar por documento en el archivo histórico', 'IMPORT_ARCHIVE_SECRET is not set');
      throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, SEARCH_OFF_TEXT);
    }
    const hmac = importDocumentHmac(secret, set.run.store_id, document);
    if (!hmac) throw invalid('Escribe el documento completo, con sus números.');
    return hmac;
  }

  /**
   * First and last row with one of those numbers, from the index of numbers.
   * With an import its statistics do not know, Postgres goes through the whole
   * sheet to find one invoice; between these two rows there is little to go
   * through. Number by number (`LATERAL … OFFSET 0`) so that it uses the index.
   */
  private async rowsWithNumber(set: ImportArchiveSet, numbers: readonly string[]): Promise<{ gte: number; lte: number }> {
    const [{ first, last }] = await importScopedQueryRaw<{ first: number | null; last: number | null }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT MIN(f."row_number")::int AS first, MAX(f."row_number")::int AS last
        FROM unnest(${[...numbers]}::text[]) AS n(number)
        CROSS JOIN LATERAL (
          SELECT e."archive_id", e."row_number" FROM "import_archive_entries" e
          WHERE ${tenantSql({ store_id: set.run.store_id }, 'e')} AND e."document_number" = n.number
          OFFSET 0
        ) f WHERE f."archive_id" = ${set.id}`,
    );
    // None: no row is past 1 and before 0.
    return { gte: first ?? 1, lte: last ?? 0 };
  }

  private async whereOf(set: ImportArchiveSet, filter: ImportArchiveFilter): Promise<Prisma.import_archive_entriesWhereInput> {
    const { date_from, date_to, numbers, document_hmac, total_min, total_max, state, reason } = filter;
    const day = (text: string) => new Date(`${text}T00:00:00.000Z`);
    return {
      archive_id: set.id,
      store_id: set.run.store_id,
      ...(date_from || date_to
        ? { entry_date: { ...(date_from ? { gte: day(date_from) } : {}), ...(date_to ? { lte: day(date_to) } : {}) } }
        : {}),
      ...(numbers ? { document_number: { in: numbers }, row_number: await this.rowsWithNumber(set, numbers) } : {}),
      ...(document_hmac ? { document_hmac } : {}),
      ...(total_min !== undefined || total_max !== undefined
        ? { total: { ...(total_min !== undefined ? { gte: total_min } : {}), ...(total_max !== undefined ? { lte: total_max } : {}) } }
        : {}),
      ...(state ? { state } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  private cursorOf(set: ImportArchiveSet, cursor: string): number {
    const [, archive, row] = /^(\d{1,10}):(\d{1,10})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8')) ?? [];
    if (idOf(archive ?? '') !== set.id) throw invalid('La página que pides no es de estos datos. Vuelve a buscar.');
    return idOf(row);
  }

  // ─── What happened to each row ──────────────────────────────────────────

  /**
   * The retries of an import write in the rows of its archive, so they count
   * too. An import that asked for no archive (`archive_status` NULL) has
   * nothing to bring.
   */
  async standing(set: ImportArchiveSet): Promise<ImportArchiveStanding> {
    const store = { store_id: set.run.store_id };
    const [{ failed, open }] = await importScopedQueryRaw<{ failed: boolean; open: boolean }[]>(
      this.prisma.withoutScope(),
      importScopedSql`WITH RECURSIVE runs AS (
          SELECT r."id", r."archive_status" FROM "import_runs" r WHERE r."id" = ${set.run.id} AND ${tenantSql(store, 'r')}
          UNION
          SELECT c."id", c."archive_status" FROM "import_runs" c JOIN runs ON c."parent_run_id" = runs."id" WHERE ${tenantSql(store, 'c')}
        )
        SELECT COALESCE(BOOL_OR("archive_status" = 'failed'), false) AS failed, COALESCE(BOOL_OR("archive_status" <> 'complete'), false) AS open FROM runs`,
    );
    return failed ? 'late' : open ? 'updating' : 'settled';
  }

  async views(set: ImportArchiveSet, entries: readonly ImportArchiveEntryRow[], standing: ImportArchiveStanding): Promise<ImportArchiveEntryView[]> {
    // Until they are final nobody is told what happened, so it is not looked for.
    const results = standing === 'settled' ? await this.results(set, entries.filter((e) => e.chunk !== null && e.state !== 'erased')) : new Map<number, RowResult>();
    return entries.map((entry) => {
      const result = results.get(entry.row_number) ?? null;
      const unsettled = standing !== 'settled' && entry.state !== 'erased' && entry.reason !== IMPORT_ARCHIVE_NOT_FULLY_READ ? standing : null;
      return {
        row_number: entry.row_number,
        ...(entry.state === 'erased'
          ? { entry_date: null, document_number: null, total: null }
          : { entry_date: dayOf(entry.entry_date), document_number: entry.document_number, total: entry.total?.toString() ?? null }),
        state: entry.state,
        provisional: unsettled !== null,
        state_text: unsettled ? UNSETTLED_STATE_TEXTS[unsettled] : (STATE_TEXTS[entry.state as ImportArchiveState] ?? entry.state),
        reason: entry.reason,
        detail: unsettled ? UNSETTLED_DETAIL_TEXTS[unsettled] : this.detailOf(entry, result),
        result: result ? { outcome: result.outcome, with_other_rows: result.folded } : null,
        entity: entry.entity,
        entity_id: entry.entity_id,
      };
    });
  }

  private detailOf(entry: ImportArchiveEntryRow, result: RowResult | null): string {
    if (entry.state === 'erased') return STATE_TEXTS.erased;
    if (entry.reason === IMPORT_ARCHIVE_NOT_FULLY_READ) return NOT_FULLY_READ_TEXT;
    if (result) {
      const did = result.folded ? FOLDED_TEXT : result.outcome === 'unchanged' && entry.entity === null ? NOTHING_DONE_TEXT : OUTCOME_TEXTS[result.outcome];
      const why = importOutcomeReasonText(result.outcome, result.failure_code);
      // Of a loaded row the code is a notice; of the rest, why it stayed out.
      return KEPT_OUTCOMES.includes(result.outcome) && why ? `${did} ${why}` : (why ?? did);
    }
    // Loaded, and nobody says any more how: never guessed.
    if (entry.state !== 'archive_only') return RESULT_GONE_TEXT;
    const { reason } = entry;
    if (reason && (IMPORT_ROW_OUTCOMES as readonly string[]).includes(reason)) return OUTCOME_TEXTS[reason as ImportRowOutcome];
    if (reason && importArchiveLabel(reason) !== importArchiveLabel('')) return importOutcomeReasonText('out_of_scope', reason) ?? RESULT_GONE_TEXT;
    return importRowIssueText(reason) ?? RESULT_GONE_TEXT;
  }

  /**
   * The result `ImportArchiveRepository.syncStates` took the state of each row
   * from: the one of the import or of its retries that says the same record,
   * or the same reason. `loaded` covers the rows that were already the same and
   * the ones that went in the record of another row; only this tells them apart.
   *
   * It goes row by row through an index, whatever Postgres believes there is:
   * a new import is not in its statistics, and joining the two big tables made
   * it compare every row with every row. Each `OFFSET 0` keeps its lookup
   * apart, and inside it there are only the columns of ONE index: the key of
   * `import_row_outcomes`, and `(store_id, entity, entity_id)` of the items.
   */
  private async results(set: ImportArchiveSet, entries: readonly ImportArchiveEntryRow[]): Promise<Map<number, RowResult>> {
    if (entries.length === 0) return new Map();
    const store = { store_id: set.run.store_id };
    const found = await importScopedQueryRaw<FoundResult[]>(
      this.prisma.withoutScope(),
      importScopedSql`WITH RECURSIVE runs AS (
          SELECT ${set.run.id}::int AS id
          UNION
          SELECT c."id" FROM "import_runs" c JOIN runs ON c."parent_run_id" = runs.id WHERE ${tenantSql(store, 'c')}
        ), tries AS MATERIALIZED (
          SELECT ${set.run.id}::int AS run_id, ${set.source_id}::int AS source_id
          UNION ALL
          SELECT x."run_id", x."source_id"
          FROM "import_sources" s
          JOIN runs ON runs.id <> s."run_id"
          JOIN "import_tables" x ON x."run_id" = runs.id AND x."table_key" = ${set.table_key} AND ${tenantSql(store, 'x')}
          JOIN "import_sources" cs ON cs."id" = x."source_id" AND cs."run_id" = x."run_id" AND cs."archive_key" = s."archive_key"
          WHERE s."id" = ${set.source_id} AND s."run_id" = ${set.run.id} AND ${tenantSql(store, 's')}
            AND COALESCE((x."row_ledger" ->> 'retry')::boolean, false)
        )
        SELECT o."run_id", o."row_number", o."outcome", o."failure_code", o."entity", o."entity_id",
          CASE WHEN o."outcome" = 'unchanged' AND o."entity_id" IS NOT NULL THEN EXISTS (
            SELECT 1 FROM (
              SELECT m."run_id", m."action" FROM "import_run_items" m
              WHERE ${tenantSql(store, 'm')} AND m."entity" = o."entity" AND m."entity_id" = o."entity_id"
              OFFSET 0
            ) m WHERE m."run_id" = o."run_id" AND m."action" = 'created'
          ) ELSE false END AS folded
        FROM tries y
        CROSS JOIN unnest(${entries.map((e) => e.row_number)}::int[]) AS w(row_number)
        CROSS JOIN LATERAL (
          SELECT r."store_id", r."run_id", r."row_number", r."outcome", r."failure_code", r."entity", r."entity_id"
          FROM "import_row_outcomes" r
          WHERE r."run_id" = y.run_id AND r."source_id" = y.source_id AND r."table_key" = ${set.table_key} AND r."row_number" = w.row_number
          OFFSET 0
        ) o
        WHERE ${tenantSql(store, 'o')}`,
    );
    const entryOf = new Map(entries.map((e) => [e.row_number, e]));
    const results = new Map<number, RowResult>();
    // The newest try that says what the row says.
    for (const result of found.sort((a, b) => b.run_id - a.run_id)) {
      if (!results.has(result.row_number) && saysTheSame(entryOf.get(result.row_number)!, result)) results.set(result.row_number, result);
    }
    return results;
  }

  private async periods(ids: readonly number[]): Promise<Map<number, { from: string; to: string }>> {
    if (ids.length === 0) return new Map();
    const store = { store_id: this.access.context().store_id };
    // One look at each end of the index of dates per set, however many rows it has.
    const rows = await importScopedQueryRaw<{ id: number; from: string | null; to: string | null }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT a."id",
          (SELECT MIN(e."entry_date") FROM "import_archive_entries" e WHERE e."archive_id" = a."id" AND ${tenantSql(store, 'e')})::text AS "from",
          (SELECT MAX(e."entry_date") FROM "import_archive_entries" e WHERE e."archive_id" = a."id" AND ${tenantSql(store, 'e')})::text AS "to"
        FROM "import_archives" a WHERE a."id" = ANY(${[...ids]}::int[]) AND ${tenantSql(store, 'a')}`,
    );
    return new Map(rows.flatMap(({ id, from, to }) => (from && to ? [[id, { from, to }] as const] : [])));
  }

  // ─── Who may see it ─────────────────────────────────────────────────────

  /**
   * What each set asks for that the person does not have (§18.2). A set is one
   * table, so the products of a book with a payroll sheet ask for nothing more.
   * It is recognized as in the download of the original
   * (`import-archive-payroll.ts`), in every import of the same file, and by the
   * columns kept here, which no purge takes. What nobody recognized, or a
   * document whose original is all there is, asks as its whole file does.
   */
  private async missingPermissions(sets: readonly ImportArchiveSet[]): Promise<Map<number, string[]>> {
    const ctx = this.access.context();
    if (ctx.is_super_admin || sets.length === 0) return new Map();
    const store_id = ctx.store_id;
    const sources = (await this.prisma.import_sources.findMany({
      where: { store_id, sha256: { in: [...new Set(sets.map((s) => s.source.sha256))] } },
      select: { id: true, sha256: true },
    })) as { id: number; sha256: string }[];
    const shaOf = new Map(sources.map((s) => [s.id, s.sha256]));
    const wholeFile = (set: ImportArchiveSet) => set.table_key === IMPORT_ARCHIVE_ORIGINAL_KEY;
    const tables = (await this.prisma.import_tables.findMany({
      where: {
        store_id,
        source_id: { in: sources.map((s) => s.id) },
        ...(sets.some(wholeFile) ? {} : { table_key: { in: [...new Set(sets.map((s) => s.table_key))] } }),
      },
      select: {
        id: true, source_id: true, table_key: true, target_key: true, deferred_kind: true, unsupported_kind: true,
        is_payroll: true, column_map: true, is_manual: true, decided_by: true,
      },
    })) as (ImportArchiveTable & { id: bigint; source_id: number; table_key: string; is_manual: boolean })[];
    const cards = (await this.prisma.import_decisions.findMany({
      where: { store_id, kind: 'target', table_id: { in: tables.map((t) => t.id) } },
      select: { table_id: true, suggested: true, chosen: true },
    })) as (ImportArchiveTargetCard & { table_id: bigint | null })[];
    const granted = ctx.permissions ?? [];
    return new Map(
      sets.map((set) => {
        const mine = tables.filter(
          (t) =>
            shaOf.get(t.source_id) === set.source.sha256 &&
            (wholeFile(set) || t.table_key === set.table_key) &&
            // Written by hand: it is of its own import, not of the file.
            (!t.is_manual || t.source_id === set.source_id),
        );
        const ids = new Set(mine.map((t) => t.id));
        const kept: ImportArchiveTable = {
          target_key: set.kind,
          deferred_kind: null,
          unsupported_kind: set.kind,
          column_map: columnNames(set.columns).map((header) => ({ header })),
        };
        const unread = wholeFile(set) ? mine.every((t) => t.is_manual) : mine.length === 0;
        const needed = importArchivePayrollPermissions([...mine, kept], cards.filter((c) => c.table_id !== null && ids.has(c.table_id)), { unread });
        return [set.id, needed.filter((permission) => !granted.includes(permission))] as const;
      }),
    );
  }

  private originalOf(set: ImportArchiveSet): ImportArchiveSetView['original'] {
    const { id, file_name, archived_at, archive_deleted_at } = set.source;
    return { source_id: id, file_name, available: archived_at !== null && archive_deleted_at === null };
  }

  // ─── Trace ──────────────────────────────────────────────────────────────

  /** `extra` never carries a value of the file nor the document somebody searched. */
  async record(set: ImportArchiveSet, action: string, extra: Record<string, unknown> = {}): Promise<void> {
    await this.audit.log({
      userId: this.access.context().user_id,
      storeId: set.run.store_id,
      organizationId: set.run.organization_id,
      action,
      resource: AUDIT_RESOURCE,
      resourceId: set.run.id,
      metadata: {
        public_id: set.run.public_id,
        archive_id: set.id,
        kind: set.kind,
        source_id: set.source_id,
        files: [{ file_name: set.source.file_name, sha256: set.source.sha256 }],
        ...extra,
      },
    });
  }

  private tell(set: ImportArchiveSet, errorType: string, title: string, message: string): void {
    this.alerts?.capture({
      source: 'http',
      process: '/store/imports/archive',
      errorType,
      severity: 'critical',
      title,
      message: message.slice(0, 500),
      details: { run_id: set.run.id, archive_id: set.id },
      storeId: set.run.store_id,
      organizationId: set.run.organization_id,
      groupKey: errorType.toLowerCase().replace(/_/g, '-'),
      context: { module: 'Importador', action: 'consultar el archivo histórico (D21)', origin: 'http:importador/archivo' },
    });
  }
}

/** «fact-120» → «Fact-120». */
const capitalized = (number: string): string => number.toLowerCase().replace(/\p{L}+/gu, (word) => word[0].toUpperCase() + word.slice(1));

const invalid = (message: string): VendixHttpException => new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, message);
