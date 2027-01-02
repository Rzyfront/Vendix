import { createHmac, timingSafeEqual } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { IMPORT_DEFERRED_LABELS, IMPORT_UNSUPPORTED_LABELS } from '../classify/cascade/target-labels';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_ROW_OUTCOMES, IMPORT_TARGET_KEYS, importTargetEnabled, type ImportRowOutcome } from '../contracts/imports-contract';
import { importOutcomeReasonText, importRowIssueText } from '../outcomes/import-row-outcomes.labels';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { buildHeaderNames } from '../normalize/layout-detection';
import type { ImportArchiveFilterDto, ImportArchiveState, QueryImportArchivesDto, SearchImportArchiveEntriesDto } from './dto/import-archive.dto';
import { ImportArchiveParty, MAY_BE_A_DOCUMENT, importArchiveSecret, importDocumentHmac, importNameHmacs, importNameWords, importNumberHmac, importNumberToken, mayHoldNumberAsDocument, readImportName } from './import-archive-index';
import { importArchivePayrollPermissions, type ImportArchiveTable, type ImportArchiveTargetCard } from './import-archive-payroll';
import { importArchiveChunkKey } from './import-archive-writer.service';
import { IMPORT_ARCHIVE_ORIGINAL_DELETED } from './backfill/import-archive-backfill.repository';
import { IMPORT_ARCHIVE_MAX_UNREADABLE, IMPORT_ARCHIVE_NOT_FULLY_READ, IMPORT_ARCHIVE_ORIGINAL_KEY } from './import-archive.repository';

/** `audit_logs` of the historical archive (§18.2): the same resource as the original of an import. */
export const IMPORT_ARCHIVE_AUDIT_RESOURCE = 'import_run';
export const IMPORT_ARCHIVE_AUDIT_ACTIONS = {
  set_viewed: 'import.archive_set_viewed',
  row_viewed: 'import.archive_row_viewed',
  searched: 'import.archive_searched',
  export_requested: 'import.archive_export_requested',
  export_downloaded: 'import.archive_export_downloaded',
  set_deleted: 'import.archive_set_deleted',
  attachments_added: 'import.archive_attachments_added',
  attachment_downloaded: 'import.archive_attachment_downloaded',
  person_searched: 'import.archive_person_searched',
  person_erased: 'import.archive_person_erased',
} as const;

const SET_NOT_FOUND_TEXT = 'No encontramos esos datos.';
const ROW_NOT_FOUND_TEXT = 'No encontramos esa fila.';
const ROWS_LOST_TEXT = 'No encontramos el contenido de estas filas. Ya avisamos a soporte.';
const ROWS_UNREADABLE_TEXT = 'No pudimos leer estas filas. Intenta de nuevo en un momento.';
const PAYROLL_TEXT = 'Estos datos son de empleados o de nómina. Para verlos necesitas permiso para ver Nómina.';
const PAGES_OFF_TEXT = 'El archivo histórico no se puede recorrer por páginas en este momento. Avísale a soporte.';
const SEARCH_OFF_TEXT = 'La búsqueda por documento o por nombre no está disponible en este momento. Ya avisamos a soporte.';
const NAME_NOT_FOUND_TEXT = 'No encontramos ese nombre. Se busca por palabras completas: revisa cómo está escrito, o busca por número, documento, fecha o total.';
const NAME_PART_IGNORED_TEXT = 'Del nombre solo se buscan palabras completas: las letras y cifras sueltas y los números de documento no cuentan.';
const NAME_INVALID_TEXT = 'Escribe al menos una palabra completa del nombre. Un documento se busca en su propio filtro.';
const PARTY_UNREAD_TEXT = 'No pudimos leer el cliente ni el estado de esta fila. Intenta de nuevo en un momento.';
const PARTY_LOST_TEXT = 'No encontramos el cliente ni el estado de esta fila. Ya avisamos a soporte.';
const UNDATED_TEXT = 'Hay filas sin fecha o con una fecha que no pudimos leer: no salen al filtrar por fecha. Búscalas por número, documento o nombre.';
const CURSOR_TEXT = 'La página que pides no es de estos datos. Vuelve a buscar.';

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
const ORIGINAL_DELETED_TEXT = 'El archivo original se eliminó antes de guardar sus filas, así que aquí no hay datos para consultar.';
/** The only entry of a file without rows: no result will ever change it. */
const FINAL_REASONS: readonly (string | null)[] = [IMPORT_ARCHIVE_NOT_FULLY_READ, IMPORT_ARCHIVE_ORIGINAL_DELETED];
const NOT_READ_TEXT = 'No pudimos leer este archivo. Consúltalo en su original.';

const STATE_TEXTS: Readonly<Record<ImportArchiveState, string>> = {
  loaded: 'Cargada',
  reverted: 'Carga deshecha',
  erased: 'Dato eliminado a solicitud',
  archive_only: 'Solo consulta',
};

/** Results of a row that has a record in the store because of its import: `loaded`, or `reverted` once undone. */
const KEPT_OUTCOMES: readonly ImportRowOutcome[] = ['created', 'updated', 'unchanged'];

/** Objects of S3 read at once for one page: its rows may be in as many as it has. */
const PAGE_CHUNK_READS = 8;
/** Objects that fail before the rest of the page is not even tried: S3 is down. */
const PAGE_FAILED_READS = 3;
/** What a list shows of a cell; the row whole has the rest. */
const PARTY_CHARS = 255;
const SOURCE_STATE_CHARS = 120;

const MAX_INT = 2_147_483_647;
const idOf = (text: string): number => (/^\d{1,10}$/.test(text) && Number(text) <= MAX_INT ? Number(text) : 0);

/** An import whose rows are not in the archive yet. */
export interface ImportArchiveUnsaved {
  /** `failed`: it is tried again. `lost`: nobody could read its file and it is not tried any more. */
  state: 'saving' | 'failed' | 'lost';
  import_number: number;
}

/** A number that is looked for. */
interface NumberSearch {
  /** All the ways it may be written in one column: «FV-120», «fv120» and «FV 120» are one. */
  forms: string[];
  /** The same number in two columns: «FV» and «120». */
  apart: { prefixes: string[]; numbers: string[] } | null;
  /** The same number in the rows that do not have it in clear: it may be a cédula ({@link importNumberHmac}). */
  hidden: string[];
  /**
   * What was written may also be a cédula or a NIT: every row of that person
   * comes too, with its number in clear or not. Only some of them would read as
   * all there is, because who searches stops at the first answer.
   */
  document: string | null;
}

const cased = (text: string): string[] => [text, text.toUpperCase(), text.toLowerCase(), capitalized(text)];

/**
 * What goes before the number of a document most of the times: «120» is also
 * the «FV-120» written in one column. The ones of each store come from its own
 * files ({@link ImportArchiveQueryService.ownPrefixes}).
 */
const USUAL_PREFIXES = ['FV', 'FE', 'FVE', 'FEV', 'FC', 'FAC', 'FACT', 'POS', 'SETT', 'SETP', 'DS', 'RC', 'CE', 'OC', 'NC', 'ND'];
/** Siigo and others number each kind of document in series: «FV-1-1234». */
const USUAL_SERIES = ['FV', 'FC', 'RC', 'CE', 'NC', 'ND'].flatMap((prefix) => Array.from({ length: 9 }, (_, i) => `${prefix}-${i + 1}-`));
const BETWEEN = ['-', '', ' '];

/** How much of the archive {@link ImportArchiveQueryService.ownPrefixes} reads. */
const PREFIX_SETS = 200;
const PREFIX_ROWS = 200;
const PREFIXES = 200;

/** The longest consecutive another system fills with zeros: «0000000120». */
const PADDED_DIGITS = 10;
/** «120» is also «000120», and the other way round. */
function paddedFigures(figure: string): string[] {
  const own = figure.replace(/^0+(?=\d)/, '');
  return [...new Set([figure, own, ...Array.from({ length: Math.max(0, PADDED_DIGITS - own.length) }, (_, i) => own.padStart(own.length + i + 1, '0'))])];
}

/** `own`: what the files of the store write before the number, as they do: «FEV-», «POS 2-». */
function numberForms(written: string, own: readonly string[] = []): Omit<NumberSearch, 'hidden' | 'document'> {
  // «#120» is how some lists write it.
  const number = written.replace(/^#\s*(?=\d)/, '');
  if (/^\d+$/.test(number)) {
    const figures = paddedFigures(number);
    const filled = figures.flatMap((figure) => [figure, `#${figure}`, ...USUAL_PREFIXES.flatMap((prefix) => BETWEEN.map((between) => `${prefix}${between}${figure}`))]);
    const prefixed = USUAL_PREFIXES.flatMap((prefix) => BETWEEN.map((between) => `${prefix}${between}${number}`)).flatMap(cased);
    const series = USUAL_SERIES.flatMap((prefix) => [`${prefix}${number}`, `${prefix.toLowerCase()}${number}`]);
    const known = own.flatMap((prefix) => figures.map((figure) => `${prefix}${figure}`));
    return { forms: [...new Set([number, ...filled, ...prefixed, ...series, ...known])], apart: null };
  }
  const [, prefix, figure] = /^([a-z]{1,6}|[a-z]{1,6}\d{1,3}(?=[\s-]))[\s-]*(\d+)$/i.exec(number) ?? [];
  // «FV-1-2034» may be «FV-1» and «2034»; stuck together it would be another one.
  const [, series, consecutive] = /^([a-z]{1,6}-\d{1,3})-(\d+)$/i.exec(number) ?? [];
  if (series) return { forms: [...new Set(cased(number))], apart: { prefixes: [...new Set(cased(series))], numbers: paddedFigures(consecutive) } };
  const figures = prefix ? paddedFigures(figure) : [];
  const ways = [number, ...figures.flatMap((one) => BETWEEN.map((between) => `${prefix}${between}${one}`))];
  return { forms: [...new Set(ways.flatMap(cased))], apart: prefix ? { prefixes: [...new Set(cased(prefix))], numbers: figures } : null };
}

/** `secret`: without it only the numbers in clear are found. */
function numberSearch(written: string, secret: string | null, storeId: number, own: readonly string[]): NumberSearch {
  const found = numberForms(written, own);
  if (!secret) return { ...found, hidden: [], document: null };
  const hidden = found.forms.map((form) => importNumberHmac(secret, storeId, form));
  return {
    ...found,
    hidden: [...new Set(hidden.filter((hmac): hmac is string => hmac !== null))],
    document: MAY_BE_A_DOCUMENT.test(written) ? importDocumentHmac(secret, storeId, written) : null,
  };
}

/** The same ones in the rows whose `document_hmac` is the one of their third party ({@link importNumberToken}). */
const numberTokens = ({ hidden }: Pick<NumberSearch, 'hidden'>): string[] => hidden.map(importNumberToken);

/** What the index of numbers has of them: {@link NumberSearch.apart} also brings the «120» of other prefixes. */
const indexedNumbers = ({ forms, apart }: Pick<NumberSearch, 'forms' | 'apart'>): string[] => (apart ? [...new Set([...forms, ...apart.numbers])] : forms);

export const IMPORT_ARCHIVE_SET_SELECT = {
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
export type ImportArchiveSet = Prisma.import_archivesGetPayload<{ select: typeof IMPORT_ARCHIVE_SET_SELECT }>;

/** What narrows the rows, ready for the database: the document and each word of the name are already their HMAC. */
export interface ImportArchiveFilter {
  date_from?: string;
  date_to?: string;
  number?: NumberSearch;
  document_hmac?: string;
  name_hmacs?: string[];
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
  document_prefix: true,
  total: true,
  state: true,
  reason: true,
  entity: true,
  entity_id: true,
} as const satisfies Prisma.import_archive_entriesSelect;

export type ImportArchiveEntryRow = Prisma.import_archive_entriesGetPayload<{ select: typeof ENTRY_SELECT }>;

/** A row with the set it is of. */
interface ListedRow extends ImportArchiveEntryRow {
  archive_id: number;
}

/** Where a page of the list by type ended. */
interface ListedCursor {
  archive_id: number;
  row_number: number;
  entry_date: string | null;
}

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
  /** «Importar ahora»: it was only kept, Vendix loads its type now and its original is still there (u6-16). */
  can_import: boolean;
  missing_permissions: string[];
}

/** A set by itself. */
export interface ImportArchiveSetDetail extends ImportArchiveSetView {
  /** What its sheet had above the table (titles, the period, who made it), without the names of its columns. */
  above: string[][];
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

/** A row as a list shows it: with the two facts that are only in S3. */
export interface ImportArchiveListedView extends ImportArchiveEntryView {
  /** Name of the customer, supplier or third party, as it came; `null` when the row has none. */
  third_party: string | null;
  /** What the previous system said of it («Pagada», «Devuelta»). */
  source_state: string | null;
  /** Why the two above are missing, when they could not be read. */
  content_note: string | null;
}

/** The sets of one type, for its card. */
export interface ImportArchiveKindView {
  kind: string;
  label: string;
  /** Rows the person may see: those of `sets`. */
  total: number;
  sets: number;
  /** Sets that ask for a permission the person does not have: they count nowhere else. */
  locked_sets: number;
  missing_permissions: string[];
}

/** What a search by number that found nothing could not look at: no row of those files has a number. */
export type ImportArchiveNumberless = 'all' | 'some';

export interface ImportArchiveKindEntries {
  kind: string;
  label: string;
  data: (ImportArchiveListedView & { archive_id: number })[];
  next_cursor: string | null;
  total?: number;
  notice?: string;
  without_number?: ImportArchiveNumberless;
  locked_sets: number;
  missing_permissions: string[];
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
  /** Rows above the table, also its header row; only the first object has them. */
  above: string[][];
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
/** Names of the columns of a set, as Postgres has them: the ones with a document, masked. */
export const columnNames = (columns: unknown): string[] =>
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
 * recognized it. Nothing here writes, except the audit of each set, search or row somebody opens.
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
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.import_archivesWhereInput = {
      ...this.visible(),
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.source_system ? { source_system: query.source_system } : {}),
    };
    const [sets, total] = await Promise.all([
      this.prisma.import_archives.findMany({ where, select: IMPORT_ARCHIVE_SET_SELECT, orderBy: { id: 'desc' }, skip: (page - 1) * limit, take: limit }) as Promise<ImportArchiveSet[]>,
      this.prisma.import_archives.count({ where }),
    ]);
    return { data: await this.setViews(sets), total, page, limit };
  }

  /** One set, with what its sheet had above the table: the title often says which year or which branch it is. */
  async set(archiveId: string): Promise<ImportArchiveSetDetail> {
    const set = await this.open(archiveId);
    const [view] = await this.setViews([set]);
    const above = await this.aboveOf(set);
    // What the sheet had above the table is content of the file: its look is audited as the one of a row.
    await this.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.set_viewed);
    return { ...view, above };
  }

  private async setViews(sets: readonly ImportArchiveSet[]): Promise<ImportArchiveSetView[]> {
    const [missing, periods, leftOut] = await Promise.all([
      this.missingPermissions(sets),
      this.periods(sets.map((s) => s.id)),
      this.leftOut(sets.filter((set) => this.isLoadable(set.kind))),
    ]);
    return sets.map((set) => {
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
        can_import: locked.length === 0 && leftOut.has(set.id) && this.originalOf(set).available,
        missing_permissions: locked,
      };
    });
  }

  /** Whether Vendix loads that type now. */
  isLoadable(kind: string): boolean {
    return (IMPORT_TARGET_KEYS as readonly string[]).includes(kind) && importTargetEnabled(kind);
  }

  /** Of `sets`, those whose table was only kept: its import had nowhere to load it. */
  async leftOut(sets: readonly ImportArchiveSet[]): Promise<Set<number>> {
    if (sets.length === 0) return new Set();
    const tables = await this.prisma.import_tables.findMany({
      where: {
        store_id: this.access.context().store_id,
        target_key: null,
        OR: sets.map((set) => ({
          run_id: set.run.id,
          source_id: set.source_id,
          table_key: set.table_key,
          AND: [{ OR: [{ deferred_kind: set.kind }, { unsupported_kind: set.kind }] }],
        })),
      },
      select: { run_id: true, source_id: true, table_key: true },
    });
    const kept = new Set(tables.map((t) => `${t.run_id}:${t.source_id}:${t.table_key}`));
    return new Set(sets.filter((set) => kept.has(`${set.run.id}:${set.source_id}:${set.table_key}`)).map((set) => set.id));
  }

  private async aboveOf(set: ImportArchiveSet): Promise<string[][]> {
    // Without rows yet there is no object to read.
    if ((await this.lastChunk(set)) === null) return [];
    const { above, columns } = await this.readChunk(set, 0);
    const rows = above.filter((cells) => cells.some((cell) => cell.trim() !== ''));
    // The names of the columns are already in the table.
    const header = rows.length > 0 && buildHeaderNames(rows[rows.length - 1].map((cell) => cell.trim()), columns.length);
    return header && JSON.stringify(header) === JSON.stringify(columns) ? rows.slice(0, -1) : rows;
  }

  /** The rule of `ImportRunAccessService.visible`: without `store:imports:read`, only the imports of the person. */
  private visible(): Prisma.import_archivesWhereInput {
    const { store_id, organization_id, user_id } = this.access.context();
    return { store_id, organization_id, ...(this.access.canOpen({ user_id: 0 }) ? {} : { run: { user_id } }) };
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

  /** Which of these sets the person may open: of the others, a request that goes through the whole store says no more than how much there is (u6-14). */
  async openable(sets: readonly ImportArchiveSet[]): Promise<Set<number>> {
    const missing = await this.missingPermissions(sets);
    return new Set(sets.filter((set) => this.access.canOpen(set.run) && !missing.get(set.id)?.length).map((set) => set.id));
  }

  /** A set of the store in the context, for a job: whoever asked for it was checked when they did. */
  async find(id: number): Promise<ImportArchiveSet | null> {
    if (id <= 0) return null;
    return (await this.prisma.import_archives.findFirst({
      where: { id, store_id: this.access.context().store_id },
      select: IMPORT_ARCHIVE_SET_SELECT,
    })) as ImportArchiveSet | null;
  }

  // ─── Rows ───────────────────────────────────────────────────────────────

  async entries(
    archiveId: string,
    query: SearchImportArchiveEntriesDto,
  ): Promise<{ data: ImportArchiveListedView[]; next_cursor: string | null; total?: number; notice?: string; without_number?: ImportArchiveNumberless }> {
    const set = await this.open(archiveId);
    const limit = query.limit ?? 50;
    const filter = await this.searchOf(set, query);
    const after = query.cursor == null ? null : this.cursorOf(set, filter, query.cursor);
    // Before the rows: what changes after this look only makes them newer.
    const standing = await this.standing(set);
    const [rows, total] = await Promise.all([
      this.page(set, filter, after ?? 0, limit + 1),
      after === null ? this.count(set, filter) : undefined,
    ]);
    const shown = rows.slice(0, limit);
    const views = await this.views(set, shown, standing);
    const parties = await this.parties(shown.map((entry) => ({ set, entry })));
    // Once per search, also the one without filters: which ones, never what was typed in them.
    if (after === null) await this.record(set, IMPORT_ARCHIVE_AUDIT_ACTIONS.searched, { filters: Object.keys(filter) });
    return {
      data: views.map((view, i) => ({ ...view, ...parties[i] })),
      // By row of the file, which never changes: a page never repeats nor skips one, whatever is archived meanwhile.
      next_cursor: rows.length > limit ? this.cursorTo('', set.id, shown[shown.length - 1].row_number, filter) : null,
      ...(total === undefined ? {} : { total }),
      ...noticeOf(filter, total, standing, query.name, after === null && (await this.hasUndated([set], filter))),
      ...(total === 0 ? await this.withoutNumber([set], filter) : {}),
    };
  }

  // ─── By type ────────────────────────────────────────────────────────────

  /**
   * The last import of the person whose rows are not kept yet, so an empty
   * page never reads as «there was nothing»; one that failed goes first. One
   * whose file nobody can read is said until a later import keeps its rows.
   */
  async unsaved(): Promise<ImportArchiveUnsaved | null> {
    const { store_id, organization_id, user_id } = this.access.context();
    // The mark of the reconciler, which stops there (`requeueArchive`).
    const unreadable = { table_key: IMPORT_ARCHIVE_ORIGINAL_KEY, status: 'failed', row_count: { gt: 0 } };
    const stopped = {
      AND: [
        { archives: { some: unreadable } },
        { archives: { none: { ...unreadable, OR: [{ row_count: { lt: IMPORT_ARCHIVE_MAX_UNREADABLE } }, { source: { archive_deleted_at: { not: null } } }] } } },
      ],
    };
    const last = (statuses: string[], where: Prisma.import_runsWhereInput = {}) =>
      this.prisma.import_runs.findFirst({
        where: { store_id, organization_id, archive_status: { in: statuses }, ...(this.access.canOpen({ user_id: 0 }) ? {} : { user_id }), ...where },
        select: { id: true, number: true },
        orderBy: { id: 'desc' },
      });
    const failed = await last(['failed'], { NOT: stopped });
    if (failed) return { state: 'failed', import_number: failed.number };
    const saving = await last(['pending', 'writing']);
    if (saving) return { state: 'saving', import_number: saving.number };
    const lost = await last(['failed'], stopped);
    return lost && !(await last(['complete'], { id: { gt: lost.id } })) ? { state: 'lost', import_number: lost.number } : null;
  }

  /** Every type the store keeps, with its rows. */
  async kinds(): Promise<ImportArchiveKindView[]> {
    const sets = await this.setsOf();
    const missing = await this.missingPermissions(sets);
    const rows = await this.rowCounts(sets);
    const kinds = new Map<string, ImportArchiveSet[]>();
    for (const set of sets) kinds.set(set.kind, [...(kinds.get(set.kind) ?? []), set]);
    return [...kinds]
      .map(([kind, all]) => {
        const { open, ...locked } = unlocked(all, missing);
        return { kind, label: importArchiveLabel(kind), total: open.reduce((sum, set) => sum + (rows.get(set.id) ?? 0), 0), sets: open.length, ...locked };
      })
      .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, 'es'));
  }

  /**
   * The rows of every set of a type in one list, the newest first and the ones
   * without a date at the end. Permissions stay per set: one the person may
   * not open brings no rows nor counts, and the answer says what is missing.
   */
  async kindEntries(kind: string, query: SearchImportArchiveEntriesDto): Promise<ImportArchiveKindEntries> {
    if (!/^[a-z_]{1,40}$/.test(kind)) throw invalid('El tipo de dato no es válido.');
    const all = await this.setsOf(kind);
    const { open, ...locked } = unlocked(all, await this.missingPermissions(all));
    const limit = query.limit ?? 50;
    const filter = await this.searchOf(open[0] ?? null, query);
    const after = query.cursor == null ? null : await this.listedCursor(kind, open, filter, query.cursor);
    // Before the rows: what changes after this look only makes them newer.
    const standings = await this.standings(open);
    const [rows, total] = await Promise.all([this.listed(open, filter, after, limit + 1), after === null ? this.countListed(open, filter) : undefined]);
    const shown = rows.slice(0, limit);

    const setOf = new Map(open.map((set) => [set.id, set]));
    const views = new Map<ListedRow, ImportArchiveEntryView>();
    for (const id of new Set(shown.map((row) => row.archive_id))) {
      const mine = shown.filter((row) => row.archive_id === id);
      (await this.views(setOf.get(id)!, mine, standings.get(id)!)).forEach((view, i) => views.set(mine[i], view));
    }
    const parties = await this.parties(shown.map((entry) => ({ set: setOf.get(entry.archive_id)!, entry })));
    if (after === null) await this.recordKind(kind, open, Object.keys(filter));
    const last = shown[shown.length - 1];
    const worst = [...standings.values()].reduce<ImportArchiveStanding>((a, b) => (a === 'late' || b === 'settled' ? a : b), 'settled');
    return {
      kind,
      label: importArchiveLabel(kind),
      data: shown.map((row, i) => ({ archive_id: row.archive_id, ...views.get(row)!, ...parties[i] })),
      // By a row of the file, whose set, number and date never change: a page never repeats nor skips one.
      next_cursor: rows.length > limit ? this.cursorTo(kind, last.archive_id, last.row_number, filter) : null,
      ...(total === undefined ? {} : { total }),
      ...noticeOf(filter, total, worst, query.name, after === null && (await this.hasUndated(open, filter))),
      ...(total === 0 ? await this.withoutNumber(open, filter) : {}),
      ...locked,
    };
  }

  /** The sets the person may know of, of one type or of all. */
  private async setsOf(kind?: string): Promise<ImportArchiveSet[]> {
    return (await this.prisma.import_archives.findMany({
      where: { ...this.visible(), ...(kind ? { kind } : {}) },
      select: IMPORT_ARCHIVE_SET_SELECT,
      orderBy: { id: 'asc' },
    })) as ImportArchiveSet[];
  }

  /** The sets of these types the person may open: one that asks for more than they have is left out. */
  async openSets(kinds: readonly string[]): Promise<ImportArchiveSet[]> {
    const sets = (await this.prisma.import_archives.findMany({
      where: { ...this.visible(), kind: { in: [...kinds] } },
      select: IMPORT_ARCHIVE_SET_SELECT,
      orderBy: { id: 'asc' },
    })) as ImportArchiveSet[];
    return unlocked(sets, await this.missingPermissions(sets)).open;
  }

  /** Rows of each set: a whole one says how many it has; of the rest, the ones already indexed. */
  private async rowCounts(sets: readonly ImportArchiveSet[]): Promise<Map<number, number>> {
    const counts = new Map(sets.map((set) => [set.id, set.status === 'complete' ? set.row_count : 0]));
    const partial = sets.filter((set) => set.status !== 'complete').map((set) => set.id);
    if (partial.length) {
      const found = await this.prisma.import_archive_entries.groupBy({
        by: ['archive_id'],
        where: { store_id: this.access.context().store_id, archive_id: { in: partial } },
        _count: { _all: true },
      });
      for (const { archive_id, _count } of found) counts.set(archive_id, _count._all);
    }
    return counts;
  }

  /** The cursor only names a row: its date is in the index, also for whoever cannot see it any more. */
  private async listedCursor(kind: string, sets: readonly ImportArchiveSet[], filter: ImportArchiveFilter, cursor: string): Promise<ListedCursor> {
    const { archive_id, row_number } = this.cursorFrom(kind, filter, cursor);
    const set = sets.find((s) => s.id === archive_id);
    const found = set
      ? ((await this.prisma.import_archive_entries.findFirst({
          where: { archive_id: set.id, store_id: set.run.store_id, row_number },
          select: { archive_id: true, row_number: true, entry_date: true },
        })) as Pick<ListedRow, 'archive_id' | 'row_number' | 'entry_date'> | null)
      : null;
    if (!found) throw invalid(CURSOR_TEXT);
    // As text: a `Date` would be another day in a session that is not in UTC.
    return { ...found, entry_date: dayOf(found.entry_date) };
  }

  /**
   * Rows of `sets` past `after`, by date descending. With a filter of its own
   * index it goes from there; the others go set by set through the index of
   * dates, which has the dated rows first and then the rest, so neither
   * depends on what Postgres believes there is (see {@link results}).
   */
  private async listed(sets: readonly ImportArchiveSet[], filter: ImportArchiveFilter, after: ListedCursor | null, take: number): Promise<ListedRow[]> {
    if (sets.length === 0) return [];
    const store = { store_id: this.access.context().store_id };
    const ids = sets.map((set) => set.id);
    const conditions = conditionsOf(filter);
    const columns = Prisma.sql`e."archive_id", e."row_number", e."chunk", e."entry_date", e."document_number", e."document_prefix", e."total", e."state", e."reason", e."entity", e."entity_id"`;
    const past = after && Prisma.sql`(e."archive_id", e."row_number") > (${after.archive_id}::int, ${after.row_number}::int)`;
    const found = indexedBy(filter, store);
    if (found) {
      const beyond = !after
        ? Prisma.empty
        : after.entry_date === null
          ? Prisma.sql`AND e."entry_date" IS NULL AND ${past}`
          : Prisma.sql`AND (e."entry_date" < ${after.entry_date}::date OR e."entry_date" IS NULL OR (e."entry_date" = ${after.entry_date}::date AND ${past}))`;
      return importScopedQueryRaw<ListedRow[]>(
        this.prisma.withoutScope(),
        importScopedSql`SELECT ${columns} FROM ${found} e
          WHERE ${tenantSql(store, 'e')} AND e."archive_id" = ANY(${ids}::int[]) ${conditions} ${beyond}
          ORDER BY e."entry_date" DESC NULLS LAST, e."archive_id", e."row_number" LIMIT ${take}`,
      );
    }
    const walk = (dated: Prisma.Sql, order: Prisma.Sql, count: number) =>
      importScopedQueryRaw<ListedRow[]>(
        this.prisma.withoutScope(),
        importScopedSql`SELECT e.* FROM unnest(${ids}::int[]) AS s(id)
          CROSS JOIN LATERAL (
            SELECT ${columns} FROM "import_archive_entries" e
            WHERE ${tenantSql(store, 'e')} AND e."archive_id" = s.id AND ${dated} ${conditions}
            ORDER BY ${order} e."row_number" LIMIT ${count}
          ) e
          ORDER BY ${order} e."archive_id", e."row_number" LIMIT ${count}`,
      );
    const rows =
      after?.entry_date === null
        ? []
        : await walk(
            after
              ? Prisma.sql`e."entry_date" <= ${after.entry_date}::date AND (e."entry_date" < ${after.entry_date}::date OR ${past})`
              : Prisma.sql`e."entry_date" IS NOT NULL`,
            Prisma.sql`e."entry_date" DESC,`,
            take,
          );
    if (rows.length === take) return rows;
    const undated = after?.entry_date === null ? Prisma.sql`e."entry_date" IS NULL AND ${past}` : Prisma.sql`e."entry_date" IS NULL`;
    return [...rows, ...(await walk(undated, Prisma.empty, take - rows.length))];
  }

  private async countListed(sets: readonly ImportArchiveSet[], filter: ImportArchiveFilter): Promise<number> {
    if (sets.length === 0) return 0;
    const store = { store_id: this.access.context().store_id };
    const [{ count }] = await importScopedQueryRaw<{ count: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT COUNT(*)::int AS count FROM ${indexedBy(filter, store) ?? Prisma.sql`"import_archive_entries"`} e
        WHERE ${tenantSql(store, 'e')} AND e."archive_id" = ANY(${sets.map((set) => set.id)}::int[]) ${conditionsOf(filter)}`,
    );
    return count;
  }

  /**
   * The name of the third party and the state of the previous system of a page
   * of rows, from their objects in S3: each one is read once, a few at a time,
   * and only those two cells stay in memory. A row whose object cannot be read
   * says so and the list goes on; if S3 is down, the rest are not even tried.
   */
  private async parties(
    rows: readonly { set: ImportArchiveSet; entry: ImportArchiveEntryRow }[],
  ): Promise<Pick<ImportArchiveListedView, 'third_party' | 'source_state' | 'content_note'>[]> {
    const found = rows.map(() => ({ third_party: null as string | null, source_state: null as string | null, content_note: null as string | null }));
    const chunks = new Map<string, { set: ImportArchiveSet; chunk: number; at: number[] }>();
    rows.forEach(({ set, entry }, at) => {
      if (entry.chunk === null || entry.state === 'erased') return;
      const key = `${set.id}:${entry.chunk}`;
      const chunk = chunks.get(key) ?? { set, chunk: entry.chunk, at: [] };
      chunk.at.push(at);
      chunks.set(key, chunk);
    });
    const left = [...chunks.values()];
    let down = 0;
    const reader = async (): Promise<void> => {
      for (let next = left.shift(); next; next = left.shift()) {
        const { set, chunk, at } = next;
        let note = PARTY_UNREAD_TEXT;
        try {
          if (down < PAGE_FAILED_READS) {
            const { columns, rows: cells } = await this.readChunk(set, chunk);
            const party = new ImportArchiveParty(columns);
            const lost = at.filter((i) => !cells.has(rows[i].entry.row_number));
            if (lost.length) this.unreadable(set, new Error(`${lost.length} rows are not in chunk ${chunk} of archive ${set.id}`), true);
            for (const i of at) {
              const row = cells.get(rows[i].entry.row_number);
              if (!row) {
                found[i].content_note = PARTY_LOST_TEXT;
                continue;
              }
              found[i].third_party = party.nameOf(row.cells)?.slice(0, PARTY_CHARS) ?? null;
              found[i].source_state = party.stateOf(row.cells)?.slice(0, SOURCE_STATE_CHARS) ?? null;
            }
            continue;
          }
        } catch (error) {
          // Already told by `readChunk`.
          if ((error as VendixHttpException)?.errorCode === ErrorCodes.IMPORT_SOURCE_NOT_FOUND.code) note = PARTY_LOST_TEXT;
          else down += 1;
        }
        for (const i of at) found[i].content_note = note;
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAGE_CHUNK_READS, left.length) }, reader));
    return found;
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

  /** A filter by date leaves out the rows nobody could date. */
  private async hasUndated(sets: readonly ImportArchiveSet[], { date_from, date_to }: ImportArchiveFilter): Promise<boolean> {
    if (sets.length === 0 || !(date_from || date_to)) return false;
    const { store_id } = this.access.context();
    const row = await this.prisma.import_archive_entries.findFirst({
      where: { store_id, archive_id: { in: sets.map((set) => set.id) }, entry_date: null, chunk: { not: null }, state: { not: 'erased' } },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * Whether the number somebody looks for could not be in some of these files,
   * because Vendix found no number in them: «no row has it» would be false.
   * Only their first and last rows are read, as in {@link ownPrefixes}.
   */
  private async withoutNumber(sets: readonly ImportArchiveSet[], { number }: ImportArchiveFilter): Promise<{ without_number?: ImportArchiveNumberless }> {
    const some = sets.filter((set) => set.row_count > 0);
    const written = some.filter((set) => set.status === 'complete' && !mayHoldNumberAsDocument(columnNames(set.columns)));
    if (!number || written.length === 0) return {};
    const store = { store_id: this.access.context().store_id };
    const edge = (order: Prisma.Sql) => Prisma.sql`(SELECT x."document_number", x."document_hmac", x."name_hmacs" FROM "import_archive_entries" x
      WHERE ${tenantSql(store, 'x')} AND x."archive_id" = s."id" ORDER BY x."row_number" ${order} LIMIT ${PREFIX_ROWS})`;
    const [{ count }] = await importScopedQueryRaw<{ count: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT COUNT(*)::int AS count FROM "import_archives" s
        WHERE ${tenantSql(store, 's')} AND s."id" = ANY(${written.map((set) => set.id)}::int[]) AND NOT EXISTS (
          SELECT 1 FROM (${edge(Prisma.sql`ASC`)} UNION ALL ${edge(Prisma.sql`DESC`)}) f
          WHERE f."document_number" IS NOT NULL OR f."document_hmac" LIKE 'n%' OR EXISTS (SELECT 1 FROM unnest(f."name_hmacs") AS w(hmac) WHERE w.hmac LIKE 'n%')
        )`,
    );
    if (count === 0) return {};
    return { without_number: count === some.length ? 'all' : 'some' };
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
      const { columns, head: above = [] } = JSON.parse(head) as { columns: string[]; head?: { c: string[] }[] };
      return {
        columns,
        above: above.map((row) => row.c),
        rows: new Map(rows.map(({ n, c, p }) => [n, { cells: c, page: p ?? null }])),
      };
    } catch (error) {
      throw this.unreadable(set, error, isS3NotFoundError(error));
    }
  }

  /** What could not be read, told to the platform; `lost`: trying again gives the same. */
  unreadable(set: ImportArchiveSet, error: unknown, lost: boolean): VendixHttpException {
    const message = (error as Error)?.message ?? String(error);
    this.logger.error(`Archive ${set.id} of import run ${set.run.public_id} not read: ${message}`);
    this.tell(set, 'IMPORT_ARCHIVE_UNREADABLE', 'El importador no pudo leer filas del archivo histórico', message);
    return lost
      ? new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, ROWS_LOST_TEXT)
      : new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, ROWS_UNREADABLE_TEXT);
  }

  // ─── Filters ────────────────────────────────────────────────────────────

  /** {@link filterOf} of what a person looks for: «120» is also the «FEV-120» of this store. */
  async searchOf(set: ImportArchiveSet | null, dto: ImportArchiveFilterDto): Promise<ImportArchiveFilter> {
    return this.filterOf(set, dto, /^#?\s*\d+$/.test(dto.number ?? '') ? await this.ownPrefixes() : []);
  }

  /**
   * What the files of this store write before the number of their documents.
   * Only the first and the last rows of each file are read: a file numbers all
   * its documents alike, and the whole archive may have a million rows.
   */
  private async ownPrefixes(): Promise<string[]> {
    const store = { store_id: this.access.context().store_id };
    const edge = (order: Prisma.Sql) => Prisma.sql`SELECT x."document_number" FROM "import_archive_entries" x
      WHERE ${tenantSql(store, 'x')} AND x."archive_id" = a."id" ORDER BY x."row_number" ${order} LIMIT ${PREFIX_ROWS}`;
    const found = await importScopedQueryRaw<{ prefix: string }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT DISTINCT substring(f."document_number" from '^(.*[^0-9])[0-9]+$') AS prefix
        FROM (SELECT s."id" FROM "import_archives" s WHERE ${tenantSql(store, 's')} ORDER BY s."id" DESC LIMIT ${PREFIX_SETS}) a
        CROSS JOIN LATERAL ((${edge(Prisma.sql`ASC`)}) UNION ALL (${edge(Prisma.sql`DESC`)})) f
        WHERE f."document_number" ~ '[^0-9][0-9]+$' LIMIT ${PREFIXES}`,
    );
    return found.map(({ prefix }) => prefix);
  }

  /** `set`: the one to blame if the search is off. */
  filterOf(set: ImportArchiveSet | null, dto: ImportArchiveFilterDto, own: readonly string[] = []): ImportArchiveFilter {
    const { date_from, date_to, total_min, total_max, state, reason } = dto;
    if (date_from && date_to && date_from > date_to) throw invalid('La fecha inicial es posterior a la final.');
    if (total_min !== undefined && total_max !== undefined && total_min > total_max) throw invalid('El total mínimo es mayor que el máximo.');
    const number = dto.number || undefined;
    const document = dto.document || undefined;
    const name = dto.name || undefined;
    return {
      ...(date_from ? { date_from } : {}),
      ...(date_to ? { date_to } : {}),
      // Exact, so it goes by the index: as it was typed, FV-1, fv-1 and Fv-1, and also FV1 and FV 1.
      ...(number ? { number: numberSearch(number, importArchiveSecret(), this.access.context().store_id, own) } : {}),
      ...(document ? { document_hmac: this.hmacOf(set, document) } : {}),
      ...(name ? { name_hmacs: this.nameHmacsOf(set, name) } : {}),
      ...(total_min !== undefined ? { total_min } : {}),
      ...(total_max !== undefined ? { total_max } : {}),
      ...(state ? { state } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  private hmacOf(set: ImportArchiveSet | null, document: string): string {
    const hmac = importDocumentHmac(this.secretOf(set), this.access.context().store_id, document);
    if (!hmac) throw invalid('Escribe el documento completo, con sus números.');
    return hmac;
  }

  /** Every word of the name, in any order: the same ones are the same search. */
  private nameHmacsOf(set: ImportArchiveSet | null, name: string): string[] {
    const words = importNameWords(name);
    if (words.length === 0) throw invalid(NAME_INVALID_TEXT);
    return importNameHmacs(this.secretOf(set), this.access.context().store_id, words).sort();
  }

  private secretOf(set: ImportArchiveSet | null): string {
    const secret = importArchiveSecret();
    if (secret) return secret;
    if (set) {
      this.tell(set, 'IMPORT_ARCHIVE_SECRET_MISSING', 'Falta IMPORT_ARCHIVE_SECRET: no se puede buscar por documento ni por nombre en el archivo histórico', 'IMPORT_ARCHIVE_SECRET is not set');
    }
    throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, SEARCH_OFF_TEXT);
  }

  /**
   * First and last row with one of those numbers, from the index of numbers.
   * With an import its statistics do not know, Postgres goes through the whole
   * sheet to find one invoice; between these two rows there is little to go
   * through. Number by number (`LATERAL … OFFSET 0`) so that it uses the index.
   */
  private async rowsWithNumber(set: ImportArchiveSet, number: NumberSearch): Promise<{ gte: number; lte: number }> {
    const [{ first, last }] = await importScopedQueryRaw<{ first: number | null; last: number | null }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT MIN(f."row_number")::int AS first, MAX(f."row_number")::int AS last
        FROM ${withNumber(number, { store_id: set.run.store_id })} f WHERE ${tenantSql({ store_id: set.run.store_id }, 'f')} AND f."archive_id" = ${set.id}`,
    );
    // None: no row is past 1 and before 0.
    return { gte: first ?? 1, lte: last ?? 0 };
  }

  private async whereOf(set: ImportArchiveSet, filter: ImportArchiveFilter): Promise<Prisma.import_archive_entriesWhereInput> {
    const { date_from, date_to, number, document_hmac, name_hmacs, total_min, total_max, state, reason } = filter;
    const day = (text: string) => new Date(`${text}T00:00:00.000Z`);
    return {
      archive_id: set.id,
      store_id: set.run.store_id,
      ...(date_from || date_to
        ? { entry_date: { ...(date_from ? { gte: day(date_from) } : {}), ...(date_to ? { lte: day(date_to) } : {}) } }
        : {}),
      ...(number
        ? {
            OR: [{ document_number: { in: number.forms } }, ...(number.apart ? [{ document_number: { in: number.apart.numbers }, document_prefix: { in: number.apart.prefixes } }] : []), { document_number: null, document_hmac: { in: number.hidden } }, { name_hmacs: { hasSome: numberTokens(number) } }, ...(number.document ? [{ document_hmac: number.document }] : [])],
            row_number: await this.rowsWithNumber(set, number),
          }
        : {}),
      ...(document_hmac ? { document_hmac } : {}),
      ...(name_hmacs ? { name_hmacs: { hasEvery: name_hmacs } } : {}),
      ...(total_min !== undefined || total_max !== undefined
        ? { total: { ...(total_min !== undefined ? { gte: total_min } : {}), ...(total_max !== undefined ? { lte: total_max } : {}) } }
        : {}),
      ...(state ? { state } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  private cursorOf(set: ImportArchiveSet, filter: ImportArchiveFilter, cursor: string): number {
    const { archive_id, row_number } = this.cursorFrom('', filter, cursor);
    if (archive_id !== set.id) throw invalid(CURSOR_TEXT);
    return row_number;
  }

  /**
   * Signed for that person, list and filters: only the first page leaves its
   * trace, so nobody gets to the next ones without having gone through it.
   * `list`: the type, or empty in the rows of one set.
   */
  private cursorTo(list: string, archiveId: number, row: number, filter: ImportArchiveFilter): string {
    const { store_id, user_id } = this.access.context();
    const secret = importArchiveSecret();
    // Never signed with an empty key: anybody could write that cursor.
    if (!secret) throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE, PAGES_OFF_TEXT);
    const signature = createHmac('sha256', secret)
      .update(`cursor:${JSON.stringify([store_id, user_id, list, archiveId, row, filter])}`)
      .digest('hex')
      .slice(0, 32);
    return Buffer.from(`${archiveId}:${row}:${signature}`).toString('base64url');
  }

  private cursorFrom(list: string, filter: ImportArchiveFilter, cursor: string): { archive_id: number; row_number: number } {
    const [, archive, row] = /^(\d{1,10}):(\d{1,10}):[a-f0-9]{32}$/.exec(Buffer.from(cursor, 'base64url').toString('utf8')) ?? [];
    if (!archive || !importArchiveSecret()) throw invalid(CURSOR_TEXT);
    const expected = Buffer.from(this.cursorTo(list, Number(archive), Number(row), filter), 'utf8');
    const actual = Buffer.from(cursor, 'utf8');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw invalid(CURSOR_TEXT);
    return { archive_id: Number(archive), row_number: Number(row) };
  }

  // ─── What happened to each row ──────────────────────────────────────────

  async standing(set: ImportArchiveSet): Promise<ImportArchiveStanding> {
    return (await this.standings([set])).get(set.id)!;
  }

  /**
   * The retries of an import write in the rows of its archive, so they count
   * too. An import that asked for no archive (`archive_status` NULL) has
   * nothing to bring.
   *
   * `failed` is two things. With the mark of an original nobody can read
   * (`ImportArchiveRepository.noteUnreadable`), the attempt got to the end: the
   * mark (its `row_count` says how many times; a document half-read has none)
   * goes after every state is written, so a set that is whole has its last
   * word, however many times the other file fails. Without it (S3, the
   * database or the key; `doubtUnreadable` takes the mark away when a later
   * attempt ends so) nobody knows where it stopped.
   */
  private async standings(sets: readonly ImportArchiveSet[]): Promise<Map<number, ImportArchiveStanding>> {
    if (sets.length === 0) return new Map();
    const store = { store_id: this.access.context().store_id };
    const found = await importScopedQueryRaw<{ id: number; cut: boolean; open: boolean; unreadable: boolean }[]>(
      this.prisma.withoutScope(),
      importScopedSql`WITH RECURSIVE runs AS (
          SELECT r."id" AS root, r."id", r."archive_status" FROM "import_runs" r
          WHERE r."id" = ANY(${[...new Set(sets.map((set) => set.run.id))]}::int[]) AND ${tenantSql(store, 'r')}
          UNION
          SELECT runs.root, c."id", c."archive_status" FROM "import_runs" c JOIN runs ON c."parent_run_id" = runs."id" WHERE ${tenantSql(store, 'c')}
        ), told AS (
          SELECT runs.root, runs."archive_status", runs."archive_status" = 'failed' AND EXISTS (
            SELECT 1 FROM "import_archives" a
            WHERE a."run_id" = runs."id" AND a."table_key" = ${IMPORT_ARCHIVE_ORIGINAL_KEY} AND a."status" = 'failed' AND a."row_count" > 0 AND ${tenantSql(store, 'a')}
          ) AS marked FROM runs
        )
        SELECT root AS id,
          COALESCE(BOOL_OR("archive_status" = 'failed' AND NOT marked), false) AS cut,
          COALESCE(BOOL_OR("archive_status" NOT IN ('complete', 'failed')), false) AS open,
          COALESCE(BOOL_OR(marked), false) AS unreadable
        FROM told GROUP BY root`,
    );
    const byRun = new Map(found.map((run) => [run.id, run]));
    return new Map(
      sets.map((set) => {
        const run = byRun.get(set.run.id);
        // Whole, or the mark itself, which says why there is nothing else.
        const said = set.status === 'complete' || (set.table_key === IMPORT_ARCHIVE_ORIGINAL_KEY && set.status === 'failed' && set.row_count > 0);
        return [set.id, !run || run.cut ? 'late' : run.open ? 'updating' : run.unreadable && !said ? 'late' : 'settled'] as const;
      }),
    );
  }

  async views(set: ImportArchiveSet, entries: readonly ImportArchiveEntryRow[], standing: ImportArchiveStanding): Promise<ImportArchiveEntryView[]> {
    // Until they are final nobody is told what happened, so it is not looked for.
    const results = standing === 'settled' ? await this.results(set, entries.filter((e) => e.chunk !== null && e.state !== 'erased')) : new Map<number, RowResult>();
    return entries.map((entry) => {
      const result = results.get(entry.row_number) ?? null;
      const unsettled = standing !== 'settled' && entry.state !== 'erased' && !FINAL_REASONS.includes(entry.reason) ? standing : null;
      return {
        row_number: entry.row_number,
        ...(entry.state === 'erased'
          ? { entry_date: null, document_number: null, total: null }
          : { entry_date: dayOf(entry.entry_date), document_number: numberOf(entry), total: entry.total?.toString() ?? null }),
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
    if (entry.reason === IMPORT_ARCHIVE_ORIGINAL_DELETED) return ORIGINAL_DELETED_TEXT;
    // The mark of an original nobody could read.
    if (entry.chunk === null) return NOT_READ_TEXT;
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
          name: set.name,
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
      resource: IMPORT_ARCHIVE_AUDIT_RESOURCE,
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

  /** A search over every set of a type: it is of no import in particular. */
  private recordKind(kind: string, sets: readonly ImportArchiveSet[], filters: string[]): Promise<void> {
    return this.recordStore(IMPORT_ARCHIVE_AUDIT_ACTIONS.searched, { kind, archive_ids: sets.map((set) => set.id), filters });
  }

  /** What is of no import in particular. */
  async recordStore(action: string, metadata: Record<string, unknown>): Promise<void> {
    const { user_id, store_id, organization_id } = this.access.context();
    await this.audit.log({ userId: user_id, storeId: store_id, organizationId: organization_id, action, resource: IMPORT_ARCHIVE_AUDIT_RESOURCE, metadata });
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

/** With the prefix its file had in another column. */
const numberOf = ({ document_number, document_prefix }: Pick<ImportArchiveEntryRow, 'document_number' | 'document_prefix'>): string | null =>
  document_number !== null && document_prefix ? `${document_prefix}-${document_number}` : document_number;

const invalid = (message: string): VendixHttpException => new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, message);

/** The sets the person may open, and what the others ask for. */
function unlocked(
  sets: readonly ImportArchiveSet[],
  missing: ReadonlyMap<number, string[]>,
): { open: ImportArchiveSet[]; locked_sets: number; missing_permissions: string[] } {
  const asks = (set: ImportArchiveSet): string[] => missing.get(set.id) ?? [];
  const open = sets.filter((set) => asks(set).length === 0);
  return { open, locked_sets: sets.length - open.length, missing_permissions: [...new Set(sets.flatMap(asks))] };
}

/** What the person has to know of the whole list. */
function noticeOf(filter: ImportArchiveFilter, total: number | undefined, standing: ImportArchiveStanding, name?: string, undated = false): { notice?: string } {
  const notices = [
    ...(standing !== 'settled' && (filter.state || filter.reason) ? [UNSETTLED_FILTER_TEXTS[standing]] : []),
    ...(filter.name_hmacs && total === 0 ? [NAME_NOT_FOUND_TEXT] : []),
    ...(filter.name_hmacs && name && readImportName(name).ignored ? [NAME_PART_IGNORED_TEXT] : []),
    ...(undated ? [UNDATED_TEXT] : []),
  ];
  return notices.length ? { notice: notices.join(' ') } : {};
}

/**
 * The rows of the filter that has an index of its own, as `FROM`; `null` when
 * there is none. `OFFSET 0` with only the columns of that index inside, so
 * nothing else is tried. A HMAC is already of one store.
 */
function indexedBy(filter: ImportArchiveFilter, store: { store_id: number }): Prisma.Sql | null {
  const { document_hmac, number, name_hmacs } = filter;
  if (document_hmac) return Prisma.sql`(SELECT * FROM "import_archive_entries" x WHERE ${tenantSql(store, 'x')} AND x."document_hmac" = ${document_hmac} OFFSET 0)`;
  if (number) return withNumber(number, store);
  if (name_hmacs) return Prisma.sql`(SELECT * FROM "import_archive_entries" x WHERE x."name_hmacs" @> ${name_hmacs}::varchar[] OFFSET 0)`;
  return null;
}

/** The rows of the store with that number, in clear or not: each one by its index, and no row is in both. */
const withNumber = (number: NumberSearch, store: { store_id: number }): Prisma.Sql =>
  Prisma.sql`(SELECT f.* FROM unnest(${indexedNumbers(number)}::text[]) AS n(number) CROSS JOIN LATERAL (
      SELECT * FROM "import_archive_entries" x WHERE ${tenantSql(store, 'x')} AND x."document_number" = n.number OFFSET 0
    ) f
    UNION ALL SELECT h.* FROM unnest(${number.hidden}::text[]) AS n(hmac) CROSS JOIN LATERAL (
      SELECT * FROM "import_archive_entries" x WHERE ${tenantSql(store, 'x')} AND x."document_hmac" = n.hmac OFFSET 0
    ) h WHERE h."document_number" IS NULL
    ${number.document ? Prisma.sql`UNION ALL SELECT p.* FROM (
      SELECT * FROM "import_archive_entries" x WHERE ${tenantSql(store, 'x')} AND x."document_hmac" = ${number.document} OFFSET 0
    ) p WHERE p."document_number" IS NULL OR p."document_number" <> ALL(${indexedNumbers(number)}::text[])` : Prisma.empty}
    UNION ALL SELECT t.* FROM (
      SELECT * FROM "import_archive_entries" x WHERE x."name_hmacs" && ${numberTokens(number)}::varchar[] OFFSET 0
    ) t WHERE ${tenantSql(store, 't')} AND (t."document_number" IS NULL OR t."document_number" <> ALL(${indexedNumbers(number)}::text[]))
      AND (t."document_hmac" IS NULL OR t."document_hmac" <> ALL(${[...number.hidden, ...(number.document ? [number.document] : [])]}::text[])))`;

const numberCondition = (number: NumberSearch): Prisma.Sql => {
  const { forms, apart, hidden, document } = number;
  const written = Prisma.sql`e."document_number" = ANY(${forms}::text[]) OR (e."document_number" IS NULL AND e."document_hmac" = ANY(${hidden}::text[])) OR e."name_hmacs" && ${numberTokens(number)}::varchar[]${document ? Prisma.sql` OR e."document_hmac" = ${document}` : Prisma.empty}`;
  return apart ? Prisma.sql`(${written} OR (e."document_number" = ANY(${apart.numbers}::text[]) AND e."document_prefix" = ANY(${apart.prefixes}::text[])))` : Prisma.sql`(${written})`;
};

/** Every filter over the row `e`: ` AND …`. */
function conditionsOf(filter: ImportArchiveFilter): Prisma.Sql {
  const { date_from, date_to, number, document_hmac, name_hmacs, total_min, total_max, state, reason } = filter;
  const all = [
    ...(date_from ? [Prisma.sql`e."entry_date" >= ${date_from}::date`] : []),
    ...(date_to ? [Prisma.sql`e."entry_date" <= ${date_to}::date`] : []),
    ...(number ? [numberCondition(number)] : []),
    ...(document_hmac ? [Prisma.sql`e."document_hmac" = ${document_hmac}`] : []),
    ...(name_hmacs ? [Prisma.sql`e."name_hmacs" @> ${name_hmacs}::varchar[]`] : []),
    ...(total_min !== undefined ? [Prisma.sql`e."total" >= ${total_min}::numeric`] : []),
    ...(total_max !== undefined ? [Prisma.sql`e."total" <= ${total_max}::numeric`] : []),
    ...(state ? [Prisma.sql`e."state" = ${state}`] : []),
    ...(reason ? [Prisma.sql`e."reason" = ${reason}`] : []),
  ];
  return all.length ? Prisma.sql`AND ${Prisma.join(all, ' AND ')}` : Prisma.empty;
}
