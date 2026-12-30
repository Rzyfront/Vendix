import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'crypto';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { S3Service } from '../../../../../common/services/s3.service';
import { PlatformAlertService } from '../../../../../common/platform-alerts/platform-alert.service';
import type { PlatformAlertSeverity } from '../../../../../common/platform-alerts/platform-alert.types';
import { AIEngineService } from '../../../../../ai-engine/ai-engine.service';
import type {
  AIMessage,
  AIMessageContentPart,
} from '../../../../../ai-engine/interfaces/ai-provider.interface';
import {
  AiExtractionError,
  AiExtractionService,
  type ExtractionSchema,
  type ExtractionUsage,
} from '../../../../../common/ai-ingest/extraction/ai-extraction.service';
import { parseAiJson } from '../../../../../ai-engine/utils/ai-json.util';
import {
  DocumentPagesService,
  type OpenedPdf,
} from '../../../../../common/ai-ingest/documents/document-pages.service';
import { HEIC_UNSUPPORTED_MESSAGE } from '../../../../../common/ai-ingest/images/image-prep';
import { AiPoolService } from '../../../subscriptions/services/ai-pool.service';
import {
  checkImportRunTransition,
  importAiBatchDedupId,
  importDocumentRowRef,
  isImportDeferredKind,
  isImportUnsupportedKind,
  isSplitAiBatch,
  type FieldSpec,
  type ImportAiBatch,
  type ImportAiBatchMode,
  type ImportAiBatchReason,
  type ImportAiConsent,
  type ImportAiEstimate,
  type ImportAiUsageEntry,
  type StageProgress,
} from '../../contracts/imports-contract';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { IMPORT_DOCUMENT_EXTRACT_APP_KEY } from '../../ai/import-ai.constants';
import { ValueMasker } from '../../classify/masker';
import { CascadeTargetCatalog, importTargetChoices } from '../../classify/cascade/target-catalog';
import {
  IMPORT_AI_FINAL_SOURCE_FAILURES,
  ImportAiLaneReader,
  type ImportAiLaneReadContext,
  type ImportAiLaneReadResult,
} from '../../analysis/import-ai-lane-reader';
import type { ImportAiWork } from '../../analysis/ai-estimate.port';
import { appendReadRows, moveReadRows, writeReadBatch, type ImportReadRow } from '../../archive/import-rows-archive';
import type { ImportRowLedger } from '../../normalize/row-ledger';
import {
  recordedCalls,
  rereadMarkOf,
  usageWithAsked,
  type ImportRereadBatch,
} from '../../analysis/import-reread-rescue.service';
import { aiTablePeers, isClassified } from '../../analysis/ai-table-groups';
import { dropHalfBatch, dropHeaderOf, isEmptiedTable, wasTargetAsked, withoutEmptied } from '../../analysis/import-half-read';
import { ImportAiTablesService } from '../../analysis/import-ai-tables.service';
import { ImportAnalysisRunWriter } from '../../analysis/import-analysis-run.writer';
import { ImportStagingWriterService } from '../../staging/import-staging-writer.service';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  STAGING_REPLACED_BY_KEY,
  isStagingTableReplaced,
  type StagingLayoutOp,
  type StagingRowDoubt,
  type StagingRunRecord,
  type StagingTableRecord,
} from '../../staging/staging.types';
import { decisionColumn } from '../../staging/import-staging-decisions.service';
import {
  autoMapColumns,
  columnEntry,
  columnRef,
  readColumnMap,
  readLayoutOps,
  type StagingColumn,
} from '../../staging/staging-layout';
import { toImportRunContext } from '../../runs/import-run.view';
import { DOCX_MIME, DocxExtractor } from '../tabular/docx.extractor';
import { IMPORT_FREE_TEXT_HEADER } from '../tabular/tabular-limits';
import {
  IMPORT_AI_LOW_ROW_CONFIDENCE,
  IMPORT_AI_ROW_DOUBTS,
  IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE,
  documentNumbers,
  documentTablePage,
} from './document-extraction.validator';
import {
  HeicUnsupportedError,
  PdfPageRangePreparer,
  preparePhotoPage,
  releaseDownload,
  writePageObjects,
  type PageObjectsTarget,
  type PreparedReadPage,
} from './page-range.preparer';

export {
  IMPORT_AI_LOW_ROW_CONFIDENCE,
  IMPORT_AI_ROW_DOUBTS,
  IMPORT_AI_TRUNCATED_PAGE_REASON,
  IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE,
  IMPORT_AI_UNRECOVERED_VALUE_REASON,
} from './document-extraction.validator';

/**
 * Generic document reader of the universal importer (u4-02, §7.2 E1r–E3u,
 * §8.2). It reads with AI ONLY what the person accepted (`ai_consent`):
 * `image` pages of a PDF, photos and free text without delimiters, for every
 * target module (D10). It never decides the target: tables go to the staging
 * with `ai-` keys and, when the read closes or stops, the cascade classifies
 * them like a sheet (R12, `ImportAiTablesService`).
 *
 * Per batch (one in flight per run, 2 pages each):
 *  (1) type cut: the FIRST batch of a source whose `document_kind` is a
 *      deferred / unsupported kind leaves its table `deferred` /
 *      `unsupported` and the rest of the source `excluded` (only that batch
 *      is charged);
 *  (2) spend cap: `since_consent + batch estimate > accepted × 1,2` stops and
 *      goes back to `needs_input/ai_consent` with a new estimate of what is
 *      still pending, from the average per page observed in this run;
 *  (3) `AiPoolService.check` (closed pool → `ai_quota` pause);
 *  (4) the batch is recorded `in_flight` and `extractWithUsage` is called
 *      (never `extract` nor `extractBatches`) with `planGate: 'state_only'`
 *      and `providerPreferences: { data_collection: 'deny' }` (D14, K22);
 *  (5) E3u restores the D8 markers of the text that was masked (E2m) and the
 *      rows go to the staging; the batch is `saved` and leaves `pages_pending`.
 *
 * Charge (§8.2): the engine charges every answered call; `ai_usage` gets one
 * entry per attempt with an answer (`dedup_id` with the attempt + `call_id`),
 * so a retried job adds its own entry. A batch left `in_flight` by a crash
 * adds its estimate to `since_consent` before being asked again.
 *
 * Privacy: the masker dictionary lives only in this job's memory; nothing of
 * it (nor any page value) goes to `import_*`, logs, Redis or S3. `variables`
 * carries only `{ run_public_id, batch_index, page_range }`, because the
 * engine copies them to `ai_engine_logs.input_preview`.
 */

// ─── Schema of E3 (§7.2 «App y esquema de E3») ──────────────────────────────

export const IMPORT_DOCUMENT_KINDS = [
  'invoice',
  'delivery_note',
  'list',
  'statement',
  'bank_statement',
  'expense_receipt',
  'other',
] as const;
export type ImportDocumentKind = (typeof IMPORT_DOCUMENT_KINDS)[number];

export interface GenericExtractTable {
  title?: string;
  page: number;
  headers: string[];
  rows: (string | number | null)[][];
  /** `[row, column]`, 0-based, of cells the model could not read clearly. */
  uncertain_cells?: [number, number][];
}

export interface GenericExtractResult {
  document_kind: ImportDocumentKind;
  /** `page`: the one the pair was printed on (a batch may bring two invoices). */
  document_header?: { key: string; value: string | null; page?: number }[];
  tables: GenericExtractTable[];
  warnings?: string[];
}

export const GENERIC_DOCUMENT_SCHEMA: ExtractionSchema = {
  name: 'import_document_extract',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['document_kind', 'tables'],
    properties: {
      document_kind: { type: 'string', enum: [...IMPORT_DOCUMENT_KINDS] },
      document_header: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['key', 'value'],
          properties: { key: { type: 'string' }, value: { type: ['string', 'null'] }, page: { type: 'integer', minimum: 1 } },
        },
      },
      tables: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['page', 'headers', 'rows'],
          properties: {
            title: { type: 'string' },
            page: { type: 'integer', minimum: 1 },
            headers: { type: 'array', items: { type: 'string' } },
            rows: {
              type: 'array',
              items: { type: 'array', items: { type: ['string', 'number', 'null'] } },
            },
            uncertain_cells: {
              type: 'array',
              items: {
                type: 'array',
                items: { type: 'integer', minimum: 0 },
                minItems: 2,
                maxItems: 2,
              },
            },
          },
        },
      },
      warnings: { type: 'array', items: { type: 'string' } },
    },
  },
};

// ─── Constants ──────────────────────────────────────────────────────────────

/**
 * D14 / K22: no retention asked on EVERY read. `zdr: true` is added only after
 * the staging check of the seeded model finds zero-retention endpoints
 * (apps/backend/scripts/RUNBOOK-imports-ai-retention.md); until then only
 * `data_collection` travels and the note stays «le pedimos no guardarla».
 */
export const IMPORT_DOCUMENT_EXTRACT_PROVIDER_PREFERENCES: Readonly<Record<string, unknown>> =
  Object.freeze({ data_collection: 'deny' });

/** §7.3 fallbacks while the run has no estimate for a page. */
export const IMPORT_AI_TOKENS_PER_IMAGE_PAGE = 4_500;
export const IMPORT_AI_TOKENS_PER_STRIP = 4_500;
export const freeTextBatchTokens = (chars: number): number =>
  Math.ceil((2.2 * chars) / 4) + 600;

/** Consecutive `provider_error` batches that trip the breaker (§7.2). */
export const IMPORT_AI_PROVIDER_BREAKER = 2;
/** One retry of a rate-limited batch after 30 s (§7.2 «Límite de llamadas»). */
export const IMPORT_AI_RATE_LIMIT_RETRY_MS = 30_000;

/**
 * A D8 marker (or a piece of one) the batch dictionary could not restore. It
 * is dropped from the cell: no marker ever reaches `import_*` (E3u).
 */
const UNRESTORED_MARKER =
  /\[\s*(?:DOC|NUM|EMAIL|TEL|NOM)\s*#?\s*\d{0,6}\s*\]?|\b(?:DOC|NUM|EMAIL|TEL|NOM)#\d{1,6}\b/g;

/** Message of a source that failed by a platform AI configuration error. */
export const IMPORT_AI_CONFIG_ERROR_MESSAGE =
  'No pudimos leer este archivo con IA por un problema de configuración de Vendix. Ya avisamos al equipo; mientras tanto puedes escribirlo a mano.';
/** Message of a source whose object could not be downloaded or rendered. */
export const IMPORT_AI_FILE_UNREADABLE_MESSAGE =
  'No pudimos abrir este archivo para leerlo con IA. Puedes intentarlo de nuevo más tarde o escribirlo a mano.';
/** Message of a source of a class the generic reader does not read. */
export const IMPORT_AI_FORMAT_UNSUPPORTED_MESSAGE =
  'Este tipo de archivo no se puede leer con IA. Puedes escribirlo a mano.';

/** Source failures that a new acceptance would only repeat (not planned again). */
const FINAL_SOURCE_FAILURES = IMPORT_AI_FINAL_SOURCE_FAILURES;

/** Format classes read as free text (E2m): pasted text, .txt, Word paragraphs and free JSON. */
const FREE_TEXT_FORMAT_CLASSES: ReadonlySet<string> = new Set(['text', 'json']);

/** Platform alert types (§7.2, §13.5). */
export const IMPORT_AI_PROVIDER_DOWN_ALERT = 'import_ai_provider_down';
/**
 * Configuration error AND the ODD's default row «Cualquier otra excepción →
 * fuente failed + import_ai_config_error» (§7.2). An unknown exception keeps
 * that alert type, told apart by `details.cause = 'unexpected'`, severity
 * `warning` and only the error's class name.
 */
export const IMPORT_AI_CONFIG_ERROR_ALERT = 'import_ai_config_error';

/**
 * Provider refusal because no endpoint of the model honors
 * `data_collection: 'deny'` (OpenRouter «No endpoints found matching your
 * data policy»). Exact wording to be confirmed in staging (runbook).
 */
const DATA_POLICY_ERROR =
  /no endpoints? found|data[ _-]?policy|data_collection|zero[ -]data[ -]retention|\bzdr\b/i;

/** Codes that are platform configuration, never a pause nor `provider_error`. */
const CONFIG_ERROR_CODES = new Set([
  'AI_APP_001',
  'AI_APP_003',
  'AI_APP_005',
  'AI_VISION_001',
  'AI_CONFIG_001',
  'AI_PROVIDER_002',
  'SUBSCRIPTION_005',
  'SUBSCRIPTION_006',
]);

/**
 * `document_kind` → importer kind for the type cut. Only kinds whose module
 * is in `IMPORT_DEFERRED_KINDS` or `IMPORT_ARCHIVE_KINDS` cut anything;
 * `invoice`, `delivery_note`, `list`, `statement` and `other` always go to
 * the cascade (they have a destination in E1). `other` is NOT the
 * unsupported kind `other` («Vendix aún no los importa»): a generic document
 * is classified by its columns.
 */
export const IMPORT_DOCUMENT_KIND_TO_IMPORT_KIND: Readonly<
  Partial<Record<ImportDocumentKind, string>>
> = {
  bank_statement: 'bank_statement',
  expense_receipt: 'expenses',
};

// ─── Pure helpers ───────────────────────────────────────────────────────────

/** Splits free text at line breaks into chunks of at most `max` characters. */
export function chunkFreeText(text: string, max = IMPORT_LIMITS.freeTextBatchChars): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of text.split(/(?<=\n)/)) {
    if (current.length + line.length <= max) {
      current += line;
      continue;
    }
    if (current) chunks.push(current);
    current = '';
    // A single line longer than the batch is cut hard.
    let rest = line;
    while (rest.length > max) {
      chunks.push(rest.slice(0, max));
      rest = rest.slice(max);
    }
    current = rest;
  }
  if (current.trim()) chunks.push(current);
  return chunks;
}

/** Halves a text at the line break nearest to the middle (or the middle). */
export function halveText(text: string): [string, string] | null {
  if (text.length < 2) return null;
  const middle = Math.floor(text.length / 2);
  const before = text.lastIndexOf('\n', middle);
  const after = text.indexOf('\n', middle);
  const cut =
    before > 0 && (after < 0 || middle - before <= after - middle)
      ? before + 1
      : after > 0 && after < text.length - 1
        ? after + 1
        : middle;
  return [text.slice(0, cut), text.slice(cut)];
}

/**
 * What a cut answer (`finish_reason = length`) still holds: the longest
 * prefix that closes as JSON, trimmed at the last complete row. `null` when
 * nothing usable survives.
 */
export function salvageTruncatedJson(content: string | undefined): GenericExtractResult | null {
  if (!content) return null;
  const text = content.trim();
  for (let end = text.length; end > 0; end--) {
    const ch = text[end - 1];
    if (ch !== ']' && ch !== '}' && ch !== '"' && !/[0-9a-z]/i.test(ch)) continue;
    const candidate = closeJson(text.slice(0, end));
    if (!candidate) continue;
    try {
      const parsed = parseAiJson(candidate) as Partial<GenericExtractResult>;
      if (parsed && Array.isArray(parsed.tables)) {
        return {
          document_kind: IMPORT_DOCUMENT_KINDS.includes(parsed.document_kind as ImportDocumentKind)
            ? (parsed.document_kind as ImportDocumentKind)
            : 'other',
          tables: parsed.tables.filter(
            (t): t is GenericExtractTable =>
              !!t && Array.isArray(t.headers) && Array.isArray(t.rows),
          ),
          ...(Array.isArray(parsed.document_header) ? { document_header: parsed.document_header } : {}),
        };
      }
    } catch {
      // keep trimming
    }
  }
  return null;
}

/** Closes the open strings, arrays and objects of a JSON prefix. */
function closeJson(prefix: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of prefix) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return null;
    }
  }
  if (inString) return null;
  let out = prefix.replace(/,\s*$/, '');
  if (/:\s*$/.test(out)) return null;
  for (let i = stack.length - 1; i >= 0; i--) out += stack[i];
  return out;
}

/** The importer kind a document kind cuts to, or `null`. */
export function cutKindOf(
  kind: ImportDocumentKind | undefined,
): { status: 'deferred' | 'unsupported'; kind: string } | null {
  const mapped = kind ? IMPORT_DOCUMENT_KIND_TO_IMPORT_KIND[kind] : undefined;
  if (!mapped) return null;
  if (isImportDeferredKind(mapped)) return { status: 'deferred', kind: mapped };
  if (isImportUnsupportedKind(mapped)) return { status: 'unsupported', kind: mapped };
  return null;
}

/** `null` when the error is not the provider's data-policy refusal. */
export function isDataPolicyRefusal(error: unknown): boolean {
  if (!(error instanceof AiExtractionError) || error.failure !== 'ai_failed') return false;
  return DATA_POLICY_ERROR.test(error.response?.error ?? '') ||
    DATA_POLICY_ERROR.test(error.response?.error_code ?? '');
}

const httpCodeOf = (error: unknown): string | null => {
  const e = error as { errorCode?: unknown };
  if (typeof e?.errorCode === 'string') return e.errorCode;
  return null;
};

const httpDetailsOf = (error: unknown): Record<string, unknown> => {
  const e = error as { getResponse?: () => unknown };
  try {
    const body = typeof e?.getResponse === 'function' ? e.getResponse() : null;
    const details = (body as { details?: unknown } | null)?.details;
    return details && typeof details === 'object' ? (details as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** How one failed batch is handled (§7.2 «Fallos de un lote»). */
export type BatchFailureKind =
  | { kind: 'truncated' }
  | { kind: 'invalid' }
  | { kind: 'provider_error' }
  | { kind: 'rate_limited' }
  | { kind: 'config'; code: string }
  /** Not a known AI failure (a bug, an infrastructure error inside the engine). */
  | { kind: 'unexpected'; name: string }
  | { kind: 'pause'; reason: 'ai_quota' | 'subscription_state'; resets_at: string | null };

export function classifyBatchFailure(error: unknown): BatchFailureKind {
  if (error instanceof AiExtractionError) {
    if (error.failure === 'truncated') return { kind: 'truncated' };
    if (error.failure === 'invalid') return { kind: 'invalid' };
    if (isDataPolicyRefusal(error)) return { kind: 'config', code: 'data_policy' };
    if (error.response?.failure_reason === 'rate_limited') return { kind: 'rate_limited' };
    return { kind: 'provider_error' };
  }
  const code = httpCodeOf(error);
  if (code === 'AI_POOL_001') {
    const details = httpDetailsOf(error);
    return {
      kind: 'pause',
      reason: 'ai_quota',
      resets_at: typeof details.resets_at === 'string' ? details.resets_at : null,
    };
  }
  if (code && httpDetailsOf(error).gate === 'state') {
    return { kind: 'pause', reason: 'subscription_state', resets_at: null };
  }
  if (code === 'AI_APP_004') return { kind: 'rate_limited' };
  if (code && CONFIG_ERROR_CODES.has(code)) return { kind: 'config', code };
  // Default row: the source fails and the run goes on (§7.2, «excepción
  // desconocida → fuente failed»), but it is not reported as a configuration
  // error: only the error's class name goes to the alert (never its message).
  const name = error instanceof Error ? error.constructor.name : typeof error;
  return { kind: 'unexpected', name: code ? `${name}:${code}` : name };
}

// ─── Pause port (u4-05 binds the full pause: resume job, extension) ─────────

export type ImportAiPauseReason = 'ai_quota' | 'subscription_state';

/**
 * Where the reader leaves the run when the store's AI stops (§8.5). The
 * reader keeps everything read so far. u4-05 owns the full pause (deferred
 * resume job, `ai_pause_seq`, automatic extension); until it binds its own,
 * {@link StateImportAiReadPause} only moves the run, so a closed pool never
 * turns into `failed` nor leaves the run hanging in `analyzing`.
 */
export abstract class ImportAiReadPause {
  abstract pause(
    run: { id: number; revision: number },
    reason: ImportAiPauseReason,
    info: { resets_at: string | null; stage_progress: StageProgress[] },
  ): Promise<boolean>;
}

@Injectable()
export class StateImportAiReadPause extends ImportAiReadPause {
  constructor(private readonly prisma: StorePrismaService) {
    super();
  }

  async pause(
    run: { id: number; revision: number },
    reason: ImportAiPauseReason,
    info: { resets_at: string | null; stage_progress: StageProgress[] },
  ): Promise<boolean> {
    const check = checkImportRunTransition(
      { status: 'analyzing' },
      { status: 'needs_input', needs_input_reason: reason },
      { pages_done: 0, completed_at: null },
    );
    if (!check.ok) throw new Error(`Transición fuera del contrato: analyzing → ${reason}`);
    const updated = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: 'analyzing' },
      data: {
        status: 'needs_input',
        needs_input_reason: reason,
        stage_progress: info.stage_progress as unknown as Prisma.InputJsonValue,
        ...(info.resets_at ? { ai_resets_at: new Date(info.resets_at) } : {}),
      },
    });
    return (updated?.count ?? 0) > 0;
  }
}

/** A printed pair of the document, with the row of the page it came from. */
type HeaderPairs = { key: string; value: string; row_ref: string }[];

/**
 * `document_header` with the pairs a later part of the document brings: the
 * total is at the foot, so it often comes in the second half of a cut answer.
 * What was read or assigned before stays; `null` when nothing is new.
 */
function mergeDocumentHeader(stored: unknown, pairs: HeaderPairs): unknown {
  const box = isRecord(stored) ? stored : null;
  const list = box && !Array.isArray(box.detected) && Array.isArray(box.fields) ? 'fields' : 'detected';
  const read: unknown = box ? box[list] : stored;
  const before = (Array.isArray(read) ? read : []).filter(isRecord);
  const fresh = pairs.filter((pair) => !before.some((b) => b.key === pair.key && (b.value === pair.value || !pair.value)));
  if (!fresh.length) return null;
  // A label read without its value takes the one that came later.
  const kept = before.filter((b) => b.value || !fresh.some((pair) => pair.key === b.key));
  const merged = [...kept, ...fresh];
  return box ? { ...box, [list]: merged } : merged;
}

// ─── State of one source during the job ─────────────────────────────────────

interface SourceRow {
  id: number;
  s3_key: string | null;
  format_class: string | null;
  mime: string | null;
  pages_total: number | null;
  pages_done: number | null;
  pages_pending: number[] | null;
  pages_failed_ai: unknown;
  ai_batches: unknown;
}

type SourceKind = 'pdf' | 'photo' | 'free_text' | 'unsupported';

type SourceFailureCode = 'heic_unsupported' | 'ai_config_error' | 'file_unreadable' | 'format_unsupported';

/** Download or render failure of a source (never a provider or config error). */
class SourceUnreadableError extends Error {
  constructor(readonly original: unknown) {
    super('IMPORT_SOURCE_UNREADABLE');
  }
}

interface SourceState {
  row: SourceRow;
  kind: SourceKind;
  batches: ImportAiBatch[];
  pending: number[];
  failed: { page: number; code: ImportAiBatchReason }[];
  done: number;
  /** A batch of this source was already saved (the type cut only looks at the first). */
  hasSaved: boolean;
  /** The source failed as a whole (HEIC, configuration): nothing more is asked. */
  failedSource: boolean;
  /**
   * An earlier job left a retryable failure of this source in
   * `error_detail.sources` (`ai_config_error`, `file_unreadable`): it is
   * removed as soon as a batch of the source is saved.
   */
  staleFailure: boolean;
  /** Data of a page without tables whose lines come on the next ones (a cover page). */
  carriedHeader?: HeaderPairs;
}

/** One unit of work: pages of a PDF, strips of a photo or a text chunk. */
interface WorkItem {
  source: SourceState;
  pages: number[];
  mode: ImportAiBatchMode;
  /** Stable batch number inside the source (dedup id). */
  batch: number;
  /** Photo only: 0-based strip indexes of this item. */
  strips?: number[];
  /** Free text only (set once the source is downloaded and chunked). */
  text?: string;
  /** More parts of the same pages follow (text chunks, strip halves). */
  partial?: boolean;
  estimate: number;
}

/** What `ai_usage` looks like (other lanes keep their own keys in it). */
type UsageJson = Record<string, unknown> & {
  total?: number;
  llm_tokens?: number;
  since_consent?: number;
  estimated_tokens?: number;
  has_estimates?: boolean;
  consent_at?: string;
  entries?: ImportAiUsageEntry[];
};

const USAGE_CAS_TRIES = 5;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const asBatches = (v: unknown): ImportAiBatch[] =>
  Array.isArray(v) ? (v.filter(isRecord) as unknown as ImportAiBatch[]) : [];

const asFailed = (v: unknown): { page: number; code: ImportAiBatchReason }[] =>
  Array.isArray(v)
    ? v
        .filter((p) => isRecord(p) && Number.isInteger(p.page))
        .map((p) => ({ page: (p as { page: number }).page, code: (p as { code: ImportAiBatchReason }).code }))
    : [];

const json = (v: unknown) => v as Prisma.InputJsonValue;

/**
 * Where a batch starts writing in each of its tables (`row_number > after`),
 * recorded on the `in_flight` entry BEFORE its first row is written: a job
 * that dies mid-save leaves exactly those rows, and the retry deletes them
 * before asking again (rows are numbered from the table's max, so an `ON
 * CONFLICT` on `row_number` alone would not catch them).
 */
type StagedFrom = { table_key: string; after: number }[];
/** A staged AI table of one page and its column names (`[]` while none). */
type PageTable = { id: bigint; table_key: string; headers: string[] };
type BatchEntry = ImportAiBatch;

/** Header name for matching across parts: case, accents and spaces ignored. */
export const normalizeHeader = (h: string): string =>
  h
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/**
 * How the columns of a new part line up with a table already staged:
 * `order[i]` = index in `incoming` of the table's column `i`. `null` when the
 * columns are not the same set (the part goes to a table of its own).
 */
export function alignHeaders(existing: string[], incoming: string[]): number[] | null {
  if (existing.length !== incoming.length) return null;
  const free = incoming.map(normalizeHeader);
  const order: number[] = [];
  for (const header of existing.map(normalizeHeader)) {
    const at = free.findIndex((h, j) => h === header && !order.includes(j));
    if (at < 0) return null;
    order.push(at);
  }
  return order;
}

/** Writes of the rows of a batch to S3 before giving up, and the wait between them. */
const KEEP_READ_ATTEMPTS = 3;
const KEEP_READ_RETRY_MS = 500;

/** A ZIP container (DOCX): never sent as text. */
export const isZip = (buffer: Buffer): boolean =>
  buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;

/** Bytes that are not text (a NUL in the first 8 KB). */
const looksBinary = (buffer: Buffer): boolean => buffer.subarray(0, 8192).includes(0);

/** Column names of a staged table, in order (`[]` while it has none). */
const columnHeaders = (columnMap: unknown): string[] =>
  Array.isArray(columnMap)
    ? columnMap.map((c) => (isRecord(c) && typeof c.header === 'string' ? c.header : ''))
    : [];

/** What the reader does with a source of this class. */
const sourceKindOf = (formatClass: string | null): SourceKind =>
  formatClass === 'pdf'
    ? 'pdf'
    : formatClass === 'image'
      ? 'photo'
      : FREE_TEXT_FORMAT_CLASSES.has(formatClass ?? '')
        ? 'free_text'
        : 'unsupported';

/** One row of an answer, ready for the staging. */
interface ReadRow {
  cells: string[];
  confidence: number | null;
  doubt?: StagingRowDoubt;
  /** Columns of the table the model was not sure of / could not put back (u4-03). */
  uncertain: number[];
  unrecovered: number[];
}

/** Next attempt of a batch: one more than any attempt seen for it. */
export function nextAiBatchAttempt(
  publicId: string,
  sourceId: number,
  batch: number,
  usage: unknown,
  batches: unknown,
): number {
  const prefix = importAiBatchDedupId(publicId, sourceId, batch, 0).slice(0, -1);
  const entries = isRecord(usage) && Array.isArray(usage.entries) ? (usage.entries as ImportAiUsageEntry[]) : [];
  let max = 0;
  for (const id of [...entries.map((e) => e?.dedup_id), ...asBatches(batches).map((b) => b.dedup_id)]) {
    if (typeof id !== 'string' || !id.startsWith(prefix)) continue;
    const n = Number(id.slice(prefix.length));
    if (Number.isInteger(n) && n > max) max = n;
  }
  return max + 1;
}

// ─── Staged rows of a page (shared by the dry reread and its job, §7.6) ─────

/** `p<n>` / `p<n>t<k>` (native text) and `ai-p<n>` / `ai-p<n>-t<k>` (AI). */
const PAGE_TABLE_KEY = /^(?:ai-)?p(\d+)(?:-?t\d+)?$/;
const PAGE_ROW_REF = /^\d+:p(\d+):/;

export interface StagedPageTable {
  table: {
    id: bigint;
    table_key: string;
    status: string;
    target_key: string | null;
    movement: string | null;
    source_system: string | null;
    atomicity: string | null;
    is_payroll: boolean;
    deferred_kind: string | null;
    unsupported_kind: string | null;
    decided_by: unknown;
    column_map: unknown;
    document_header: unknown;
    layout_ops: unknown;
  };
  /**
   * Rows of the asked pages; `edits` = what the person did in each (cells,
   * leaving it out, or what to do with the record the store already had);
   * `keyed` = its key names the page (excluding it takes the row away); without
   * it, a row added by hand, which has the page of its table and stays.
   */
  rows: { id: bigint; page: number; edits: number; keyed: boolean }[];
  /** Rows of other pages in the same table: they stay. */
  others: number;
  /** The asked pages it is a table of. */
  pages: number[];
}

/** How to read a column (dates, decimals, unit) as the analysis suggested it: a reread keeps it. */
type SuggestedParse = Extract<StagingLayoutOp, { op: 'parse' }>;
const isSuggestedParse = (op: StagingLayoutOp): op is SuggestedParse => op.op === 'parse' && !!op.suggested_by;

/**
 * Adjustments of a table a reread does not keep: the ones of the person and
 * the suggested ones that change its columns or rows (split, header row…).
 */
export const lostLayoutOps = (table: Pick<StagedPageTable['table'], 'layout_ops'>): number =>
  readLayoutOps(table.layout_ops).filter((op) => !isSuggestedParse(op)).length;

/** The suggested readings of the old columns, each on its column of the new table (by name). */
function inheritedParses(old: StagedPageTable['table'], headers: string[]): StagingLayoutOp[] {
  const ops = readLayoutOps(old.layout_ops);
  // Columns moved by another adjustment: their positions say nothing here.
  if (ops.some((op) => op.op === 'merge')) return [];
  const columns = followedColumns(old);
  return ops.filter(isSuggestedParse).flatMap((op) => {
    const name = normalizeHeader(String(columns.find((c) => c.column_index === op.col)?.header ?? ''));
    const at = name ? headers.findIndex((h) => normalizeHeader(h) === name) : -1;
    return at < 0 ? [] : [{ ...op, col: at }];
  });
}

/** Columns the file gave to a table. */
const fileHeaders = (table: Pick<StagedPageTable['table'], 'column_map'>): string[] =>
  readColumnMap(table.column_map)
    .filter((c) => typeof c.column_index === 'number')
    .map((c) => String(c.header ?? ''));

/**
 * Only the names `rawColumnHeaders` gives to columns the file did not name
 * («Columna 1…N»): they say a position, not what the column is.
 */
const isUnnamed = (headers: readonly string[]): boolean =>
  headers.length > 0 && headers.every((h) => /^columna \d+$/.test(normalizeHeader(h)));

/** Columns a new table can follow by name: none when the file did not name them. */
const followedColumns = (table: Pick<StagedPageTable['table'], 'column_map'>) =>
  isUnnamed(fileHeaders(table)) ? [] : readColumnMap(table.column_map);

const isIgnored = (table: Pick<StagedPageTable['table'], 'status'>): boolean =>
  STAGING_IGNORED_TABLE_STATUSES.includes(table.status);

/**
 * What the person chose in the tables of one source that a reread is already
 * known to lose, because their columns have no name to follow: each column
 * assigned by hand, and the module (or leaving it out) of a table that is not
 * the only one that loads in its page ({@link matchRereadTables}).
 */
export function lostChoices(found: readonly StagedPageTable[]): number {
  let lost = 0;
  for (const { table, rows, pages } of found) {
    if (!rows.length || !isUnnamed(fileHeaders(table))) continue;
    lost += readColumnMap(table.column_map).filter((c) => c.decided_by === 'user' && (c.field || c.movement)).length;
    const target = isRecord(table.decided_by) && isRecord(table.decided_by.target) ? table.decided_by.target : {};
    const alone = (page: number) => found.filter((f) => !isIgnored(f.table) && f.pages.includes(page)).length === 1;
    if (target.decided_by === 'user' && (isIgnored(table) || !pages.every(alone))) lost += 1;
  }
  return lost;
}

/** Where a table goes, to compare it with another. */
const choiceOf = (table: StagedPageTable['table']): string =>
  JSON.stringify([
    STAGING_IGNORED_TABLE_STATUSES.includes(table.status) ? table.status : null,
    table.target_key,
    table.movement,
    table.deferred_kind,
    table.unsupported_kind,
  ]);

/**
 * The table of the file a page that had none continues (it failed the first
 * time): only when every one with the same columns loads to the same module.
 * Otherwise the person is asked.
 */
function siblingOf(tables: readonly StagedPageTable['table'][], headers: string[]): StagedPageTable['table'] | undefined {
  const same = tables.filter((t) => headers.length > 0 && alignHeaders(fileHeaders(t), headers) !== null);
  const [first] = same;
  if (!first?.target_key || STAGING_IGNORED_TABLE_STATUSES.includes(first.status)) return undefined;
  return same.every((t) => choiceOf(t) === choiceOf(first)) ? first : undefined;
}

const STAGED_TABLE_SELECT = {
  id: true,
  table_key: true,
  status: true,
  target_key: true,
  movement: true,
  source_system: true,
  atomicity: true,
  is_payroll: true,
  deferred_kind: true,
  unsupported_kind: true,
  decided_by: true,
  column_map: true,
  document_header: true,
  layout_ops: true,
} as const;

/**
 * Tables of a document with rows of `pages` and those rows. Tables written by
 * hand are never touched. `withEdits` also counts the work of the person in
 * each row (only the dry reread needs it: it reads the cells).
 */
export async function stagedTablesOfPages(
  prisma: Pick<StorePrismaService, 'import_tables' | 'import_staging_rows'>,
  runId: number,
  sourceId: number,
  pages: ReadonlySet<number>,
  withEdits = false,
): Promise<StagedPageTable[]> {
  const tables = ((await prisma.import_tables.findMany({
    where: { run_id: runId, source_id: sourceId, is_manual: false },
    orderBy: { id: 'asc' },
    select: STAGED_TABLE_SELECT,
  })) as StagedPageTable['table'][]).filter((t) => !isStagingTableReplaced(t));
  const out: StagedPageTable[] = [];
  for (const table of tables) {
    const keyed = PAGE_TABLE_KEY.exec(table.table_key);
    const own = keyed ? Number(keyed[1]) : null;
    const found: StagedPageTable = { table, rows: [], others: 0, pages: [] };
    let cursor: bigint | null = null;
    for (;;) {
      const rows = (await prisma.import_staging_rows.findMany({
        where: { run_id: runId, table_id: table.id, ...(cursor !== null ? { id: { gt: cursor } } : {}) },
        orderBy: { id: 'asc' },
        take: IMPORT_LIMITS.validatePageSize,
        select: { id: true, row_ref: true, ...(withEdits ? { raw: true, edited: true, excluded: true, existing_choice: true } : {}) },
      })) as { id: bigint; row_ref: string; raw?: unknown; edited?: boolean; excluded?: boolean; existing_choice?: string | null }[];
      for (const row of rows) {
        const ref = PAGE_ROW_REF.exec(row.row_ref);
        // A row added by hand has no page of its own: the one of its table.
        const page = ref ? Number(ref[1]) : own;
        if (page === null || !pages.has(page)) {
          found.others += 1;
          continue;
        }
        const raw = isRecord(row.raw) ? row.raw : {};
        const cells = (isRecord(raw.edits) ? Object.keys(raw.edits).length : 0) || (row.edited ? 1 : 0);
        // A row a layout op removed was not left out by the person.
        const leftOut = row.excluded && !raw.layout_dropped ? 1 : 0;
        const chosen = row.existing_choice && row.existing_choice !== 'keep' ? 1 : 0;
        found.rows.push({ id: row.id, page, edits: cells + leftOut + chosen, keyed: !!ref });
      }
      if (rows.length < IMPORT_LIMITS.validatePageSize) break;
      cursor = rows[rows.length - 1].id;
    }
    const on = new Set(found.rows.map((r) => r.page));
    if (own !== null && pages.has(own)) on.add(own);
    found.pages = [...on];
    if (on.size) out.push(found);
  }
  return out;
}

/** What the matching of a reread needs of a table that had rows of the page. */
export interface RereadOldTable {
  headers: string[];
  /** Left out, deferred or not supported: its rows do not load. */
  ignored: boolean;
  /** What the new table would inherit (module, movement, status), to compare. */
  choice: string;
}

/**
 * Which old table each new table of a page continues (index in `old`), by its
 * column names and never by its position. `null` = no clear answer: the
 * person decides where that table goes.
 *
 * - The same columns, in any order; or else one has every column of the other
 *   and at least two thirds of the larger one.
 * - Candidates that would give a different module or status, or more new
 *   tables than candidates, are not a clear answer.
 * - A table that does not load is only continued by one with its same columns.
 * - Columns the file did not name match nothing: only when that table is the
 *   one that loads in the page, and the answer brings a single table, it is
 *   the same one. Its module goes on; its columns do not (not by position).
 */
export function matchRereadTables(old: readonly RereadOldTable[], fresh: readonly string[][]): (number | null)[] {
  const named = (headers: readonly string[]) => headers.map(normalizeHeader).filter(Boolean);
  const before = old.map((t) => named(t.headers));
  const after = fresh.map(named);
  const same = (a: string[], b: string[]) => a.length > 0 && alignHeaders(a, b) !== null;
  const similar = (a: string[], b: string[]) => {
    const [small, large] = a.length <= b.length ? [a, b] : [b, a];
    return small.length > 0 && small.every((h) => large.includes(h)) && small.length * 3 >= large.length * 2;
  };
  const out: (number | null)[] = fresh.map(() => null);
  const used = new Set<number>();
  const settled = new Set<number>();
  for (const fits of [same, similar]) {
    const candidates = after.map((headers, i) =>
      settled.has(i) ? [] : before.flatMap((h, j) => (!used.has(j) && fits(h, headers) ? [j] : [])),
    );
    candidates.forEach((list, i) => {
      if (!list.length) return;
      settled.add(i);
      const claims = candidates.filter((other) => other.some((j) => list.includes(j))).length;
      if (claims > list.length || new Set(list.map((j) => old[j].choice)).size > 1) return;
      const j = list.find((at) => !used.has(at));
      if (j === undefined || (fits === similar && old[j].ignored)) return;
      used.add(j);
      out[i] = j;
    });
  }
  const loading = old.flatMap((t, j) => (t.ignored ? [] : [j]));
  if (fresh.length === 1 && !settled.size && loading.length === 1 && isUnnamed(old[loading[0]].headers)) return loading;
  return out;
}

export interface GenericDocumentExtractorOptions {
  /** Waits (rate-limit retry); injectable for specs. */
  sleep?: (ms: number) => Promise<void>;
}

/** Thrown inside the loop to stop it (pause, spend cap, cancel). */
class StopReading extends Error {
  constructor(readonly result: ImportAiLaneReadResult) {
    super('IMPORT_AI_STOP');
  }
}

/**
 * u4-02: the real `ImportAiLaneReader`. Lives outside `analysis/` (its graph
 * reaches the AI engine, which charges the store pool) and is bound by token
 * in `ImportsModule`. It writes only the staging and `import_*` of its run.
 */
@Injectable()
export class GenericDocumentExtractor extends ImportAiLaneReader {
  private readonly logger = new Logger(GenericDocumentExtractor.name);
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly documents: DocumentPagesService,
    private readonly extraction: AiExtractionService,
    private readonly aiEngine: AIEngineService,
    private readonly pool: AiPoolService,
    private readonly staging: ImportStagingWriterService,
    private readonly runWriter: ImportAnalysisRunWriter,
    private readonly pauser: ImportAiReadPause,
    @Optional() private readonly alerts?: PlatformAlertService,
    @Optional() private readonly catalog?: CascadeTargetCatalog,
    @Optional() options?: GenericDocumentExtractorOptions,
    /** u4-09: the cascade over what was read. */
    @Optional() private readonly aiTables?: ImportAiTablesService,
  ) {
    super();
    this.sleep = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async read(ctx: ImportAiLaneReadContext): Promise<ImportAiLaneReadResult> {
    const job = ctx.reread ? new RereadJob(this, ctx, ctx.reread.accepted_at) : new ReadJob(this, ctx);
    try {
      return await job.run();
    } catch (error) {
      if (error instanceof StopReading) return error.result;
      throw error;
    } finally {
      await job.close();
    }
  }

  /** @internal Collaborators of one job. */
  get deps() {
    return {
      prisma: this.prisma,
      s3: this.s3,
      documents: this.documents,
      extraction: this.extraction,
      aiEngine: this.aiEngine,
      pool: this.pool,
      staging: this.staging,
      runWriter: this.runWriter,
      pauser: this.pauser,
      alerts: this.alerts,
      catalog: this.catalog,
      aiTables: this.aiTables,
      sleep: this.sleep,
      logger: this.logger,
    };
  }
}

type Deps = GenericDocumentExtractor['deps'];
/** The scoped client, or a transaction: that one has no scope, so every `where` names the store. */
type ImportDb = Pick<Prisma.TransactionClient, 'import_tables' | 'import_sources' | 'import_staging_rows' | 'import_decisions'>;

/** One reading job of one run: the whole state lives here, in memory. */
class ReadJob {
  protected readonly d: Deps;
  protected readonly runRow: ImportAiLaneReadContext['run'];
  protected consent: ImportAiConsent;
  protected readonly sources: SourceState[] = [];
  private readonly preparers = new Map<number, PdfPageRangePreparer>();
  private readonly photos = new Map<number, PreparedReadPage>();
  /** PDF pages each source got in the plan (after the 50-page cap). */
  protected readonly planned = new Map<number, number[]>();
  /** The tokens add to `since_consent` (a reread has its own ceiling, §7.6). */
  protected readonly countsForConsent: boolean = true;
  private visionChecked = false;
  private visionError: string | null = null;
  private consecutiveProviderErrors = 0;
  private breakerTripped = false;
  protected batchIndex = 0;
  protected pagesToRead = 0;
  protected pagesRead = 0;
  /** Pages of each source this job reads / has read («página N de M», u2-09). */
  protected readonly sourcePages = new Map<number, { done: number; total: number }>();
  private progress: StageProgress[];

  constructor(
    reader: GenericDocumentExtractor,
    protected readonly ctx: ImportAiLaneReadContext,
  ) {
    this.d = reader.deps;
    this.runRow = ctx.run;
    // `null` only in a reread, which reads with its own mini-acceptance (§7.6).
    this.consent = ctx.consent as ImportAiConsent;
    this.progress = Array.isArray(ctx.run.stage_progress)
      ? (ctx.run.stage_progress as StageProgress[])
      : [];
  }

  /** However the job ends (read, failed, paused, cancelled), nothing of its files stays. */
  async close(): Promise<void> {
    for (const id of [...this.preparers.keys(), ...this.photos.keys()]) await this.release(id);
  }

  /** Nothing more is asked of this source: its open PDF, pages and strips go. */
  protected async release(sourceId: number): Promise<void> {
    this.photos.delete(sourceId);
    const preparer = this.preparers.get(sourceId);
    this.preparers.delete(sourceId);
    await preparer?.close();
  }

  protected get tenant(): PageObjectsTarget & { id: number } {
    return {
      id: this.runRow.id,
      organization_id: this.runRow.organization_id,
      store_id: this.runRow.store_id,
      public_id: this.runRow.public_id,
      source_id: 0,
    };
  }

  // ─── Main loop ────────────────────────────────────────────────────────────

  async run(): Promise<ImportAiLaneReadResult> {
    await this.startConsentWindow();
    await this.loadSources();
    await this.recoverOrphans();
    for (const source of this.sources) {
      if (source.kind === 'unsupported') {
        await this.failSource(source, 'format_unsupported', IMPORT_AI_FORMAT_UNSUPPORTED_MESSAGE, false);
      }
    }

    const queue = this.plan();
    this.pagesToRead = queue.reduce((sum, w) => sum + (w.mode === 'free_text' ? 0 : w.pages.length), 0);
    for (const w of queue) {
      if (w.mode === 'free_text') continue;
      const pages = this.sourcePages.get(w.source.row.id) ?? { done: 0, total: 0 };
      pages.total += w.pages.length;
      this.sourcePages.set(w.source.row.id, pages);
    }
    await this.reportProgress(queue[0]?.source.row.id);

    while (queue.length) {
      const item = queue.shift() as WorkItem;
      if (item.source.failedSource) continue;
      await this.checkpoint();
      if (this.breakerTripped) {
        // A page with only SOME parts saved by an earlier job (text chunk,
        // strip half) is not read yet: it goes `failed_ai` as a whole, and
        // `retry_pages` asks only its missing parts (dedup of saved parts).
        this.markProviderDown(item);
      } else {
        queue.unshift(...(await this.readItem(item)));
      }
      if (item.source.failedSource || !queue.some((w) => w.source === item.source)) {
        await this.release(item.source.row.id);
      }
    }
    if (this.breakerTripped) {
      await this.persistAll();
      this.alertOnce(IMPORT_AI_PROVIDER_DOWN_ALERT, 'Proveedor de IA caído en lecturas del importador');
    }

    await this.d.aiTables?.classify(this.runRow as unknown as StagingRunRecord, { checkpoint: () => this.checkpoint() });
    // Recount after the read (§12.1): over the cap the run opens `row_limit`.
    const moved = await this.d.staging.closeAiRead(this.runRow as unknown as StagingRunRecord);
    return moved ? { outcome: 'paused' } : { outcome: 'read' };
  }

  /** Waits `ms` (rate-limit retry); an abort cuts the wait, then {@link checkpoint}. */
  protected async waitOrStop(ms: number): Promise<void> {
    const signal = this.ctx.signal;
    if (!signal.aborted) {
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        onAbort = resolve;
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        await Promise.race([this.d.sleep(ms), aborted]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    }
    await this.checkpoint();
  }

  protected async checkpoint(): Promise<void> {
    if (this.ctx.signal.aborted) throw new StopReading({ outcome: 'paused' });
    if (await this.ctx.isCancelled()) throw new StopReading({ outcome: 'read' });
    // The 15-minute deadline (u4-05) aborts in that check: batches that keep
    // failing save nothing, so no report would ever cut them.
    if (this.ctx.signal.aborted) throw new StopReading({ outcome: 'paused' });
  }

  /** Reads one item; returns the items it splits into (truncated). */
  private async readItem(item: WorkItem): Promise<WorkItem[]> {
    if (item.mode === 'free_text' && item.text === undefined) return this.expandFreeText(item);
    // A part answered by an earlier job (text chunk, strip half) is not asked
    // again: its pages stay pending until the LAST part, so a resume after a
    // pause or a new consent reaches it again (§8.2 «dedup_id only avoids
    // re-asking a saved batch»).
    const prior = this.priorOutcome(item);
    if (prior === 'saved') {
      this.markPagesDone(item);
      await this.persist(item.source);
      return [];
    }
    if (prior === 'split') {
      if (item.source.kind === 'photo' && !item.strips) {
        const ready = await this.prepareOrFail(item);
        if (!ready) return [];
      }
      const split = splitTruncated(item);
      if (split) return split;
    }
    // A photo's strips are known only once it is prepared (no charge): the
    // spend cap must compare THEIR estimate, not the one-strip fallback.
    if (item.source.kind === 'photo' && !item.strips) {
      const ready = await this.prepareOrFail(item);
      if (!ready) return [];
    }
    // (2) Spend cap, with the estimate of THIS batch.
    const usage = await this.readUsage();
    // Fails closed: an acceptance without a positive ceiling (missing, 0,
    // not a number) never reads without limit; it asks for a new one.
    const cap = this.consent.accepted_estimate?.tokens_with_margin ?? this.consent.estimate?.tokens_with_margin;
    if (
      typeof cap !== 'number' ||
      !Number.isFinite(cap) ||
      cap <= 0 ||
      (usage.since_consent ?? 0) + item.estimate > cap
    ) {
      await this.stopForNewConsent();
    }
    // (3) Pool of the store.
    const decision = await this.d.pool.check(this.runRow.store_id);
    if (!decision.allowed) {
      await this.pause('ai_quota', decision.blockedBy?.resets_at ?? null);
    }

    const pages = await this.prepareOrFail(item);
    if (!pages) return [];
    return this.callAndSave(item, pages, false);
  }

  /**
   * `prepare`, failing the source on HEIC, an unreadable object (download or
   * render: `file_unreadable`, no platform alert) or a configuration error.
   */
  protected async prepareOrFail(item: WorkItem): Promise<PreparedReadPage[] | null> {
    try {
      return await this.prepare(item);
    } catch (error) {
      if (error instanceof HeicUnsupportedError) {
        await this.failSource(item.source, 'heic_unsupported', HEIC_UNSUPPORTED_MESSAGE, false);
        return null;
      }
      if (error instanceof SourceUnreadableError) {
        await this.failSource(item.source, 'file_unreadable', IMPORT_AI_FILE_UNREADABLE_MESSAGE, false);
        return null;
      }
      const failure = classifyBatchFailure(error);
      if (failure.kind === 'config') {
        await this.failSource(item.source, 'ai_config_error', IMPORT_AI_CONFIG_ERROR_MESSAGE, true);
        return null;
      }
      if (failure.kind === 'unexpected') {
        await this.failSource(item.source, 'ai_config_error', IMPORT_AI_CONFIG_ERROR_MESSAGE, failure.name);
        return null;
      }
      throw error;
    }
  }

  /**
   * What an earlier job left for this exact part (same batch number and
   * pages): `saved`, `split` (truncated and replaced by its halves) or null.
   */
  private priorOutcome(item: WorkItem): 'saved' | 'split' | null {
    const prefix = importAiBatchDedupId(this.runRow.public_id, item.source.row.id, item.batch, 0).slice(0, -1);
    const pages = item.pages.join(',');
    const last = [...item.source.batches]
      .reverse()
      .find((b) => b.dedup_id.startsWith(prefix) && b.pages.join(',') === pages);
    if (last?.status === 'saved') return 'saved';
    if (last?.status === 'excluded' && isSplitAiBatch(last)) {
      return 'split';
    }
    return null;
  }

  private async callAndSave(
    item: WorkItem,
    pages: PreparedReadPage[],
    retriedRateLimit: boolean,
  ): Promise<WorkItem[]> {
    const source = item.source;
    const masker = new ValueMasker();
    const messages = this.messagesFor(item, pages, masker, await this.headersSoFar(item));
    const attempt = await this.nextAttempt(source.row.id, item.batch);
    const dedupId = importAiBatchDedupId(this.runRow.public_id, source.row.id, item.batch, attempt);
    this.batchIndex += 1;

    // (4) in_flight BEFORE asking.
    const entry: ImportAiBatch = {
      pages: [...item.pages],
      mode: item.mode,
      estimate: item.estimate,
      tokens_in: 0,
      tokens_out: 0,
      calls: 0,
      dedup_id: dedupId,
      status: 'in_flight',
      accepted_by: this.consent.accepted_by,
      accepted_at: this.consent.accepted_at,
    };
    source.batches.push(entry);
    await this.persist(source);

    let data: GenericExtractResult;
    let truncatedRows = false;
    let answered: ExtractionUsage | null = null;
    try {
      const result = await this.extract(item, messages);
      answered = result.usage;
      data = result.data;
    } catch (error) {
      const usage = error instanceof AiExtractionError ? error.usage : undefined;
      if (usage && (usage.totalTokens > 0 || usage.promptTokens > 0 || usage.completionTokens > 0)) {
        await this.recordUsage(entry, usage);
      } else if (usage) {
        entry.calls = usage.calls;
      }
      const failure = classifyBatchFailure(error);
      switch (failure.kind) {
        case 'pause':
          // Nothing read in this batch: it is asked again on resume.
          source.batches.splice(source.batches.indexOf(entry), 1);
          await this.persist(source);
          await this.pause(failure.reason, failure.resets_at);
          return [];
        case 'config':
          entry.status = 'failed';
          await this.failSource(source, 'ai_config_error', IMPORT_AI_CONFIG_ERROR_MESSAGE, true);
          this.consecutiveProviderErrors = 0;
          return [];
        case 'unexpected':
          // Same outcome as a configuration error (the source stops, the run
          // goes on), with its own non-critical alert.
          entry.status = 'failed';
          await this.failSource(source, 'ai_config_error', IMPORT_AI_CONFIG_ERROR_MESSAGE, failure.name);
          this.consecutiveProviderErrors = 0;
          return [];
        case 'rate_limited':
          if (!retriedRateLimit) {
            source.batches.splice(source.batches.indexOf(entry), 1);
            await this.persist(source);
            // The wait honors a cancel or the job deadline: nothing more is
            // asked (nor charged) for a run that stopped meanwhile.
            await this.waitOrStop(IMPORT_AI_RATE_LIMIT_RETRY_MS);
            return this.callAndSave(item, pages, true);
          }
          await this.failBatch(entry, item, 'rate_limited');
          this.consecutiveProviderErrors = 0;
          return [];
        case 'invalid':
          await this.failBatch(entry, item, 'invalid_output');
          this.consecutiveProviderErrors = 0;
          return [];
        case 'provider_error':
          await this.failBatch(entry, item, 'provider_error');
          this.consecutiveProviderErrors += 1;
          if (this.consecutiveProviderErrors >= IMPORT_AI_PROVIDER_BREAKER) {
            this.breakerTripped = true;
          }
          return [];
        case 'truncated': {
          this.consecutiveProviderErrors = 0;
          const split = splitTruncated(item);
          if (split) {
            // The cut batch is replaced by its halves (charged anyway).
            entry.status = 'failed';
            source.batches.splice(source.batches.indexOf(entry), 1, {
              ...entry,
              status: 'excluded',
              reason: 'skipped',
              split: true,
            });
            await this.persist(source);
            return split;
          }
          const salvaged = salvageTruncatedJson(
            (error as AiExtractionError).response?.content,
          );
          const named = !source.hasSaved && !!cutKindOf(salvaged?.document_kind);
          if (!salvaged || (!named && !salvaged.tables.some((table) => table.rows.length > 0))) {
            // Nothing of the page was kept: it is a page nobody could read,
            // not one read with 0 rows (same reason as a reread).
            await this.failBatch(entry, item, 'truncated');
            return [];
          }
          data = salvaged;
          truncatedRows = true;
          break;
        }
      }
    }
    // Outside the try: a DB error here is not a provider or config failure.
    // It propagates (the processor fails the run as `analysis_infra`); only
    // a job that dies here (deploy, OOM) is retried, and that retry finds
    // the batch `in_flight` (orphan, `recoverOrphans`).
    if (answered) await this.recordUsage(entry, answered);
    this.consecutiveProviderErrors = 0;

    // (1) Type cut on the first batch of the source.
    if (!source.hasSaved) {
      const cut = cutKindOf(data.document_kind);
      if (cut) {
        await this.saveCut(item, entry, data, masker, cut);
        return [];
      }
    }

    // (5) E3u + staging.
    await this.saveTables(item, entry, data, masker, truncatedRows);
    entry.status = 'saved';
    delete (entry as BatchEntry).staged_from;
    if (truncatedRows) (entry as BatchEntry).truncated = true;
    this.markPagesDone(item);
    await this.persist(source);
    await this.clearStaleFailure(source);
    await this.reportProgress(source.row.id);
    return [];
  }

  /** The one AI call of a batch (charge and D14 rules, §8.2). */
  protected extract(
    item: WorkItem,
    messages: AIMessage[],
  ): Promise<{ data: GenericExtractResult; usage: ExtractionUsage }> {
    return this.d.extraction.extractWithUsage<GenericExtractResult>({
      appKey: IMPORT_DOCUMENT_EXTRACT_APP_KEY,
      schema: GENERIC_DOCUMENT_SCHEMA,
      messages,
      variables: {
        run_public_id: this.runRow.public_id,
        batch_index: String(this.batchIndex),
        page_range: pageRangeLabel(item),
      },
      planGate: 'state_only',
      providerPreferences: { ...IMPORT_DOCUMENT_EXTRACT_PROVIDER_PREFERENCES },
    });
  }

  // ─── Planning ─────────────────────────────────────────────────────────────

  private async loadSources(): Promise<void> {
    const { final: failedBefore, retryable: retryableBefore } = await this.sourceFailuresBefore();
    const rows = (await this.d.prisma.import_sources.findMany({
      where: { run_id: this.runRow.id, storage_status: 'stored' },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        s3_key: true,
        format_class: true,
        mime: true,
        pages_total: true,
        pages_done: true,
        pages_pending: true,
        pages_failed_ai: true,
        ai_batches: true,
      },
    })) as SourceRow[];
    for (const row of rows) {
      if (!(row.pages_pending ?? []).length) continue;
      // HEIC or a class we do not read fails the same way again: not re-planned.
      if (failedBefore.has(row.id)) continue;
      const kind = sourceKindOf(row.format_class);
      const batches = asBatches(row.ai_batches);
      this.sources.push({
        row,
        kind,
        batches,
        pending: [...(row.pages_pending ?? [])].sort((a, b) => a - b),
        failed: asFailed(row.pages_failed_ai),
        done: row.pages_done ?? 0,
        hasSaved: batches.some((b) => b.status === 'saved'),
        failedSource: false,
        staleFailure: retryableBefore.has(row.id),
      });
    }
  }

  /**
   * Source failures an earlier job left in `error_detail.sources`: `final`
   * ones (HEIC, class not read) are not planned again; `retryable` ones are,
   * and are cleared once the source reads well.
   */
  protected async sourceFailuresBefore(): Promise<{ final: Set<number>; retryable: Set<number> }> {
    const row = (await this.d.prisma.import_runs.findFirst({
      where: { id: this.runRow.id },
      select: { error_detail: true },
    })) as { error_detail: unknown } | null;
    const list = (isRecord(row?.error_detail) && Array.isArray(row!.error_detail.sources)
      ? (row!.error_detail.sources as unknown[])
      : []
    ).filter((s): s is Record<string, unknown> => isRecord(s));
    const final = new Set<number>();
    const retryable = new Set<number>();
    for (const s of list) {
      (FINAL_SOURCE_FAILURES.has(String(s.code)) ? final : retryable).add(Number(s.source_id));
    }
    return { final, retryable };
  }

  /** Pages of `source` the acceptance covers (mode `all` or its ranges). */
  private acceptedPages(source: SourceState): number[] {
    if (this.consent.mode !== 'range') return source.pending;
    const ranges = (this.consent.ranges ?? []).filter((r) => r.source_id === source.row.id);
    return source.pending.filter((p) => ranges.some((r) => p >= r.from && p <= r.to));
  }

  /** Work items in source order, capped at 50 PDF pages / 20 photos (§7.4). */
  private plan(): WorkItem[] {
    const items: WorkItem[] = [];
    let pdfPages = 0;
    let photos = 0;
    for (const source of this.sources) {
      const pages = this.acceptedPages(source);
      if (!pages.length) continue;
      if (source.kind === 'pdf') {
        const room = Math.max(0, IMPORT_LIMITS.maxAiPagesPerRun - pdfPages);
        const take = pages.slice(0, room);
        pdfPages += take.length;
        if (take.length) this.planned.set(source.row.id, take);
        for (let i = 0; i < take.length; i += IMPORT_LIMITS.aiBatchPages) {
          const group = take.slice(i, i + IMPORT_LIMITS.aiBatchPages);
          items.push({
            source,
            pages: group,
            mode: 'image',
            batch: group[0],
            estimate: this.estimateOf(source.row.id, group, IMPORT_AI_TOKENS_PER_IMAGE_PAGE),
          });
        }
      } else if (source.kind === 'photo') {
        if (photos >= IMPORT_LIMITS.maxAiImagesPerRun) continue;
        photos += 1;
        items.push({
          source,
          pages: [1],
          mode: 'image',
          batch: 1,
          estimate: this.estimateOf(source.row.id, [1], IMPORT_AI_TOKENS_PER_STRIP),
        });
      } else if (source.kind === 'free_text') {
        items.push({ source, pages: [1], mode: 'free_text', batch: 1, estimate: 0 });
      }
    }
    return items;
  }

  /** Estimate of these pages from `ai_consent.estimate` (§7.3 fallback). */
  private estimateOf(sourceId: number, pages: number[], fallback: number): number {
    const bySource = this.consent.estimate?.by_source?.find((s) => s.source_id === sourceId);
    return pages.reduce((sum, n) => {
      const page = bySource?.pages.find((p) => p.n === n);
      return sum + (page && Number.isFinite(page.tokens) ? page.tokens : fallback);
    }, 0);
  }

  // ─── E1r and E2m ──────────────────────────────────────────────────────────

  protected async prepare(item: WorkItem): Promise<PreparedReadPage[]> {
    const source = item.source;
    const target = { ...this.tenant, source_id: source.row.id };
    if (source.kind === 'photo') {
      // The photo is decoded first (no charge, no call): a HEIC the binary
      // cannot read is `heic_unsupported` even when the app is misconfigured.
      let photo = this.photos.get(source.row.id);
      if (!photo) {
        const buffer = await this.download(source);
        photo = await this.unreadableOn(() => preparePhotoPage(buffer, this.d.s3, target));
        this.photos.set(source.row.id, photo);
      }
      await this.assertVision();
      if (!item.strips) {
        item.strips = photo.images.map((_, i) => i);
        if (photo.images.length > 1) item.mode = 'strip';
        // The estimate counts the strips (§8.3) when the consent has none.
        if (!this.consent.estimate?.by_source?.some((s) => s.source_id === source.row.id)) {
          item.estimate = photo.images.length * IMPORT_AI_TOKENS_PER_STRIP;
        }
      }
      return [{ page: 1, images: item.strips.map((i) => photo!.images[i]), text: '' }];
    }
    // Free text too: the check refuses an unlinked app (`config_id` null),
    // which would otherwise fall to the platform default provider (D14).
    await this.assertVision();
    if (item.mode === 'free_text') return [{ page: 1, images: [], text: item.text ?? '' }];
    let preparer = this.preparers.get(source.row.id);
    if (!preparer) {
      // Only the pages of the plan (50-page cap applied) are ever rendered.
      preparer = new PdfPageRangePreparer(
        this.d.documents,
        this.d.s3,
        () => this.openPdf(source),
        target,
        this.planned.get(source.row.id) ?? this.acceptedPages(source),
      );
      this.preparers.set(source.row.id, preparer);
    }
    const ready = preparer;
    return this.unreadableOn(() => ready.get(item.pages));
  }

  /** Runs a file step; any failure but HEIC is `file_unreadable`. */
  private async unreadableOn<T>(step: () => Promise<T>): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (error instanceof HeicUnsupportedError) throw error;
      throw new SourceUnreadableError(error);
    }
  }

  /** `assertVisionModelLinked` once, before the first batch with images. */
  private async assertVision(): Promise<void> {
    if (this.visionError) throw this.visionErrorObject();
    if (this.visionChecked) return;
    try {
      await this.d.aiEngine.assertVisionModelLinked(IMPORT_DOCUMENT_EXTRACT_APP_KEY, {
        allowFallback: true,
      });
      this.visionChecked = true;
    } catch (error) {
      this.visionError = httpCodeOf(error) ?? 'AI_VISION_001';
      throw this.visionErrorObject();
    }
  }

  private visionErrorObject(): Error {
    const error = new Error(this.visionError ?? 'AI_VISION_001') as Error & { errorCode: string };
    error.errorCode = this.visionError && CONFIG_ERROR_CODES.has(this.visionError) ? this.visionError : 'AI_VISION_001';
    return error;
  }

  private async download(source: SourceState): Promise<Buffer> {
    if (!source.row.s3_key) throw new SourceUnreadableError(new Error('IMPORT_SOURCE_WITHOUT_OBJECT'));
    return this.unreadableOn(() => this.d.s3.downloadFile(source.row.s3_key as string));
  }

  /** The PDF of a source, open; the downloaded bytes do not outlive this call. */
  private async openPdf(source: SourceState): Promise<OpenedPdf> {
    const buffer = await this.download(source);
    try {
      return await this.d.documents.openPdf(buffer);
    } finally {
      releaseDownload(buffer);
    }
  }

  /** The text (masked, E2m) and images of one batch for the model. */
  protected messagesFor(
    item: WorkItem,
    pages: PreparedReadPage[],
    masker: ValueMasker,
    headersSoFar: string[] | null,
  ): AIMessage[] {
    const parts: AIMessageContentPart[] = [];
    const lines: string[] = [];
    if (headersSoFar?.length) {
      // A later part of the same text or photo: same columns, same order
      // (masked like the rest of the payload).
      lines.push(
        `Continuación de una tabla ya leída con estos encabezados: ${headersSoFar
          .map((h) => `"${masker.maskText(h)}"`)
          .join(', ')}. Si las filas son de esa misma tabla, usa exactamente esos encabezados en ese orden.`,
      );
    }
    if (item.mode === 'free_text') {
      lines.push(
        'Texto libre pegado o cargado por la persona (los datos personales vienen como marcadores [DOC#n], [EMAIL#n], [TEL#n], [NOM#n], [NUM#n]: cópialos tal cual).',
        'Usa page = 1.',
      );
    } else if (item.source.kind === 'photo') {
      lines.push(
        pages[0].images.length > 1
          ? `Una foto cortada en ${pages[0].images.length} tiras horizontales en orden, que se solapan un poco: no repitas las filas del solape. Usa page = 1.`
          : 'Una foto. Usa page = 1.',
      );
    } else {
      lines.push(
        `Páginas de este lote: ${item.pages.join(', ')} (${
          pages.every((p) => p.images.length > 0)
            ? 'una imagen por página, en ese orden'
            : 'el texto nativo de cada página y, solo si hace falta, su imagen'
        }). En cada tabla, "page" es el número de su página.`,
      );
      if (item.pages.length > 1) {
        lines.push(
          'En cada dato de "document_header", agrega "page" con el número de la página donde está impreso. Si hay varias facturas, repite los datos de cada una.',
        );
      }
    }
    const hint = this.fieldHint();
    if (hint) lines.push(hint);
    parts.push({ type: 'text', text: lines.join('\n') });
    for (const page of pages) {
      const text = item.mode === 'free_text' ? page.text : page.text.trim();
      if (text) {
        parts.push({
          type: 'text',
          text:
            item.mode === 'free_text'
              ? masker.maskText(text)
              : `Texto nativo de la página ${page.page}:\n${masker.maskText(text)}`,
        });
      }
      for (const image of page.images) {
        parts.push({ type: 'image_url', image_url: { url: image, detail: 'high' } });
      }
    }
    return [{ role: 'user', content: parts }];
  }

  /**
   * Columns of the page-1 table a free text or photo already staged (an
   * earlier chunk or strip half): the next part is asked to keep them.
   */
  private async headersSoFar(item: WorkItem): Promise<string[] | null> {
    if (item.mode !== 'free_text' && item.source.kind !== 'photo') return null;
    const table = (await this.d.prisma.import_tables.findFirst({
      where: { run_id: this.runRow.id, source_id: item.source.row.id, table_key: this.tableKeyOf(1, 0) },
      select: { column_map: true },
    })) as { column_map: unknown } | null;
    const headers = columnHeaders(table?.column_map);
    return headers.length ? headers : null;
  }

  /** Context hint (D10): field labels of the module the run was opened from. */
  private fieldHint(): string | null {
    const context = toImportRunContext(this.runRow.context);
    if (!context || !this.d.catalog) return null;
    let fields: readonly FieldSpec[] = [];
    try {
      fields = this.d.catalog.get(context.module)?.fields ?? [];
    } catch {
      return null;
    }
    if (!fields.length) return null;
    return `Pista (no obligatoria): la persona venía del módulo «${context.module}», cuyos campos son: ${fields
      .slice(0, 30)
      .map((f) => f.label)
      .join(', ')}. Transcribe el documento tal como está; no inventes columnas.`;
  }

  // ─── E3u and staging ──────────────────────────────────────────────────────

  /**
   * E3u: markers → values. A marker the dictionary does not know (invented or
   * deformed) is dropped from the value and the row is doubtful.
   */
  protected restoreText(value: unknown, masker: ValueMasker): { value: string; unresolved: boolean } {
    if (value == null) return { value: '', unresolved: false };
    const restored = masker.restore(String(value));
    if (!restored.unresolved) return restored;
    return {
      value: restored.value.replace(UNRESTORED_MARKER, '').replace(/\s{2,}/g, ' ').trim(),
      unresolved: true,
    };
  }

  protected tableKeyOf(page: number, index: number): string {
    return index === 0 ? `ai-p${page}` : `ai-p${page}-t${index + 1}`;
  }

  protected locatorOf(source: SourceState, page: number, index: number): string {
    const base =
      source.kind === 'photo' ? 'foto' : source.kind === 'free_text' ? 'texto pegado' : `pág. ${page}`;
    return index === 0 ? base : `${base} · tabla ${index + 1}`;
  }

  protected pageOf(item: WorkItem, table: GenericExtractTable): number {
    if (item.mode === 'free_text' || item.source.kind === 'photo') return 1;
    return item.pages.includes(table.page) ? table.page : item.pages[0];
  }

  private async saveTables(
    item: WorkItem,
    entry: ImportAiBatch,
    data: GenericExtractResult,
    masker: ValueMasker,
    truncated: boolean,
  ): Promise<void> {
    const source = item.source;
    const staging = this.runRow as unknown as StagingRunRecord;

    // Phase 1: the table each answered table goes to and where its rows
    // start; nothing is written to the rows yet.
    const perPage = new Map<number, number>();
    const used = new Set<string>();
    const pageTables = new Map<number, PageTable[]>();
    const planned: {
      table: GenericExtractTable;
      page: number;
      target: PageTable;
      headers: string[];
      order: number[] | null;
      /** No earlier part had it: with this one lost, it goes whole. */
      opened: boolean;
      base: number;
    }[] = [];
    for (const table of data.tables ?? []) {
      // An empty entry (no headers, no rows) stages nothing.
      if (!(table.headers ?? []).length && !(table.rows ?? []).length) continue;
      const page = this.pageOf(item, table);
      const index = perPage.get(page) ?? 0;
      perPage.set(page, index + 1);
      if (!pageTables.has(page)) pageTables.set(page, await this.tablesOfPage(source.row.id, page));
      const headers = (table.headers ?? []).map((h) => this.restoreText(h, masker).value);
      const { target, order } = await this.targetOf(source, page, index, headers, used, pageTables.get(page)!);
      used.add(target.table_key);
      const base = await this.d.staging.resumeFrom(staging, target.id);
      planned.push({ table, page, target, headers, order, opened: base === 0 && !target.headers.length, base });
    }
    (entry as BatchEntry).staged_from = planned.map((p) => ({ table_key: p.target.table_key, after: p.base, opened: p.opened }));
    await this.persist(source);

    // What was read is kept before anybody can correct it (u6-23).
    const read = planned.map((p) => ({ ...p, cells: this.rowsOf(p.table, masker, truncated, p.order) }));
    await this.keepRead(
      entry,
      read.flatMap(({ target, page, headers, base, cells }) =>
        this.asRead(target.table_key, page, target.headers.length ? target.headers : headers, base, cells),
      ),
    );

    // Phase 2: rows (a retry after a crash here deletes them first).
    /** Rows already staged per page, across all its tables (row_ref is per page). */
    const pageRows = new Map<number, number>();
    const headerFor = await this.placeHeaders(item, data, masker, planned);
    for (const { page, target, headers, base, cells } of read) {
      if (!pageRows.has(page)) pageRows.set(page, await this.stagedRowsOfPage(source.row.id, page));
      const pageBase = pageRows.get(page) as number;
      const rows = cells.map((row, i) => ({
        ...row,
        row_number: base + i + 1,
        page,
        // Position on the PAGE (every table of the page counts), so two
        // tables of one page never share a row_ref / group_key.
        row_in_page: pageBase + i + 1,
      }));
      pageRows.set(page, pageBase + rows.length);
      await this.setTableMeta(target.id, headers, headerFor.get(target.table_key) ?? null, {
        row_ledger: json(appendReadRows(await this.ledgerOf(target.id), base + 1, rows.length)),
      });
      if (rows.length) {
        await this.d.staging.writeRows(
          staging,
          { id: target.id, source_id: source.row.id, table_key: target.table_key },
          rows,
        );
      }
    }
  }

  /** The rows of one table as they were read, numbered like in the staging. */
  protected asRead(
    table_key: string,
    page: number,
    headers: string[],
    base: number,
    rows: readonly Pick<ReadRow, 'cells'>[],
  ): ImportReadRow[] {
    return rows.map(({ cells }, i) => ({ table_key, row_number: base + i + 1, page, headers, cells }));
  }

  /** The rows of a batch, apart from the staging (`archive/import-rows-archive.ts`). */
  protected async keepRead(entry: ImportAiBatch, rows: ImportReadRow[]): Promise<void> {
    // The answer is already paid: a passing failure of S3 does not lose it.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await writeReadBatch(this.d.s3, this.tenant, entry.dedup_id, rows);
      } catch (error) {
        if (attempt >= KEEP_READ_ATTEMPTS) throw error;
        this.d.logger.warn(`batch=${entry.dedup_id} rows not kept (attempt ${attempt}): ${(error as Error)?.message ?? error}`);
        await this.d.sleep(KEEP_READ_RETRY_MS * attempt);
      }
    }
  }

  protected async ledgerOf(tableId: bigint, db: ImportDb = this.d.prisma): Promise<ImportRowLedger | null> {
    const table = (await db.import_tables.findFirst({
      where: { id: tableId, run_id: this.runRow.id },
      select: { row_ledger: true },
    })) as { row_ledger: unknown } | null;
    return isRecord(table?.row_ledger) ? (table!.row_ledger as unknown as ImportRowLedger) : null;
  }

  /** E3u of the rows of one answered table, with why each one is doubtful. */
  protected rowsOf(
    table: GenericExtractTable,
    masker: ValueMasker,
    truncated: boolean,
    order: number[] | null,
  ): ReadRow[] {
    const uncertain = new Map<number, number[]>();
    for (const [r, c] of table.uncertain_cells ?? []) uncertain.set(r, [...(uncertain.get(r) ?? []), c]);
    /** Positions of the answer → columns of the table. */
    const placed = (cells: readonly number[]): number[] =>
      [...new Set(cells.map((c) => (order ? order.indexOf(c) : c)))].filter((c) => c >= 0).sort((a, b) => a - b);
    return (table.rows ?? []).map((cells, i) => {
      const unrecovered: number[] = [];
      const restored = (Array.isArray(cells) ? cells : []).map((cell, c) => {
        const r = this.restoreText(cell, masker);
        if (r.unresolved) unrecovered.push(c);
        return r.value;
      });
      const doubt = truncated
        ? IMPORT_AI_ROW_DOUBTS.truncated_page
        : unrecovered.length
          ? IMPORT_AI_ROW_DOUBTS.unrecovered_value
          : null;
      return {
        // Same column order as the table (a later part may list them in
        // another order).
        cells: order ? order.map((j) => restored[j] ?? '') : restored,
        confidence:
          truncated || unrecovered.length
            ? IMPORT_AI_LOW_ROW_CONFIDENCE
            : uncertain.has(i)
              ? IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE
              : null,
        ...(doubt ? { doubt: { ...doubt } } : {}),
        uncertain: placed(uncertain.get(i) ?? []),
        unrecovered: placed(unrecovered),
      };
    });
  }

  /** Staged tables of one page of the source (`ai-p<n>`, `ai-p<n>-t<k>`). */
  private async tablesOfPage(sourceId: number, page: number): Promise<PageTable[]> {
    const tables = (await this.d.prisma.import_tables.findMany({
      where: { run_id: this.runRow.id, source_id: sourceId },
      select: { id: true, table_key: true, column_map: true },
    })) as { id: bigint; table_key: string; column_map: unknown }[];
    const key = new RegExp(`^ai-p${page}(?:-t\\d+)?$`);
    return tables
      .filter((t) => key.test(t.table_key))
      .map((t) => ({ id: t.id, table_key: t.table_key, headers: columnHeaders(t.column_map) }));
  }

  /**
   * The table a part's table goes to. The n-th table of a page goes to
   * `ai-p<page>[-t<n>]` as always; when that table already has OTHER
   * columns (a later text chunk or strip half named them differently), it
   * goes to another table of the page with the same columns, else to a new
   * one: rows never land under another table's headers.
   */
  private async targetOf(
    source: SourceState,
    page: number,
    index: number,
    headers: string[],
    used: Set<string>,
    existing: PageTable[],
  ): Promise<{ target: PageTable; order: number[] | null }> {
    const fits = (t: PageTable): { ok: boolean; order: number[] | null } => {
      if (!t.headers.length) return { ok: true, order: null };
      const order = alignHeaders(t.headers, headers);
      return { ok: order !== null, order: order && order.some((j, i) => j !== i) ? order : null };
    };
    const preferred = this.tableKeyOf(page, index);
    const candidates = [
      ...existing.filter((t) => t.table_key === preferred),
      ...existing.filter((t) => t.table_key !== preferred),
    ].filter((t) => !used.has(t.table_key));
    for (const t of candidates) {
      const fit = fits(t);
      if (fit.ok) return { target: t, order: fit.order };
    }
    // First free `ai-p<page>[-t<k>]` from the preferred position on.
    const taken = (key: string) => used.has(key) || existing.some((t) => t.table_key === key);
    let k = index;
    while (taken(this.tableKeyOf(page, k))) k += 1;
    const key = this.tableKeyOf(page, k);
    const id = await this.d.staging.ensureTable(this.runRow as unknown as StagingRunRecord, {
      source_id: source.row.id,
      table_key: key,
      locator: this.locatorOf(source, page, k),
      layout: 'grid',
    });
    if (id === null) throw new StopReading({ outcome: 'read' });
    const created: PageTable = { id, table_key: key, headers: [] };
    existing.push(created);
    return { target: created, order: null };
  }

  /**
   * Rows already staged for `page` of the source, in all its tables
   * (`ai-p<n>`, `ai-p<n>-t2`…). Row numbers are dense per table, so the sum
   * of their last row numbers is the count.
   */
  private async stagedRowsOfPage(sourceId: number, page: number): Promise<number> {
    const tables = (await this.d.prisma.import_tables.findMany({
      where: { run_id: this.runRow.id, source_id: sourceId },
      select: { id: true, table_key: true },
    })) as { id: bigint; table_key: string }[];
    const key = new RegExp(`^ai-p${page}(?:-t\\d+)?$`);
    let total = 0;
    for (const table of tables) {
      if (!key.test(table.table_key)) continue;
      total += await this.d.staging.resumeFrom(this.runRow as unknown as StagingRunRecord, table.id);
    }
    return total;
  }

  /**
   * `document_header` restored and put with the lines it is about: each pair
   * goes to the first table of its page (of the batch, when the model does not
   * say the page). A page with only the totals goes to the last table read
   * before it; one before any table, to the next one.
   */
  private async placeHeaders(
    item: WorkItem,
    data: GenericExtractResult,
    masker: ValueMasker,
    planned: readonly { page: number; target: PageTable }[],
  ): Promise<Map<string, HeaderPairs>> {
    const source = item.source;
    const placed = new Map<string, HeaderPairs>();
    const put = (key: string, pairs: HeaderPairs) => placed.set(key, [...(placed.get(key) ?? []), ...pairs]);
    const byPage = this.headersByPage(item, data, masker, planned[0]?.page ?? item.pages[0]);
    const carried = source.carriedHeader;
    if (carried && planned.length) {
      source.carriedHeader = undefined;
      const [next] = documentNumbers(byPage.get(planned[0].page));
      const last = documentNumbers(carried).pop();
      // The lines of another invoice: the carried one had none.
      if (!next || !last || next === last) put(planned[0].target.table_key, carried);
    }
    for (const [page, pairs] of [...byPage].sort(([a], [b]) => a - b)) {
      const own = planned.find((p) => p.page === page) ?? [...planned].reverse().find((p) => p.page < page && !this.otherInvoice([placed.get(p.target.table_key)], pairs));
      if (own) {
        put(own.target.table_key, pairs);
        continue;
      }
      if (await this.attachHeader(source, page, pairs)) continue;
      const next = planned.find((p) => p.page > page);
      if (!next) source.carriedHeader = [...(source.carriedHeader ?? []), ...pairs];
      else if (!this.otherInvoice([pairs], byPage.get(next.page) ?? [])) put(next.target.table_key, pairs);
    }
    return placed;
  }

  /** `document_header` restored, by page; `fallback` when the model does not say it. */
  protected headersByPage(
    item: WorkItem,
    data: GenericExtractResult,
    masker: ValueMasker,
    fallback: number,
  ): Map<number, HeaderPairs> {
    const source = item.source;
    const byPage = new Map<number, HeaderPairs>();
    for (const h of (data.document_header ?? []).filter((pair) => pair && pair.key)) {
      const said = item.mode !== 'free_text' && source.kind === 'pdf' && h.page !== undefined && item.pages.includes(h.page);
      const page = said ? (h.page as number) : fallback;
      const pair = {
        key: this.restoreText(h.key, masker).value,
        value: this.restoreText(h.value, masker).value,
        row_ref: importDocumentRowRef(source.row.id, page, 1),
      };
      byPage.set(page, [...(byPage.get(page) ?? []), pair]);
    }
    return byPage;
  }

  /** Whether `pairs` name another invoice than the last one of `headers`. */
  private otherInvoice(headers: readonly unknown[], pairs: HeaderPairs): boolean {
    const last = headers.flatMap((header) => documentNumbers(header)).pop();
    const [mine] = documentNumbers(pairs);
    return !!last && !!mine && last !== mine;
  }

  /**
   * The header of a page without tables, to the last table read before it that
   * loads something of its invoice; `false` when there is none of its invoice.
   */
  protected async attachHeader(source: SourceState, page: number, pairs: HeaderPairs): Promise<boolean> {
    const id = await this.headerTable(source, page, pairs, this.d.prisma);
    if (id === null) return false;
    await this.setTableMeta(id, null, pairs);
    return true;
  }

  protected async headerTable(source: SourceState, page: number, pairs: HeaderPairs, db: ImportDb): Promise<bigint | null> {
    const mine = { run_id: this.runRow.id, store_id: this.runRow.store_id };
    const tables = ((await db.import_tables.findMany({
      where: { ...mine, source_id: source.row.id, is_manual: false },
      orderBy: { id: 'asc' },
      select: { id: true, table_key: true, status: true, document_header: true, decided_by: true },
    })) as { id: bigint; table_key: string; status: string; document_header: unknown; decided_by: unknown }[])
      // One left without rows with its page does not load: the header would go with it.
      .filter((t) => !isStagingTableReplaced(t) && !isEmptiedTable(t))
      .map((t) => ({ ...t, page: documentTablePage({ table_key: t.table_key, is_manual: false }) }))
      .filter((t): t is typeof t & { page: number } => t.page !== null && t.page <= page)
      .sort((a, b) => a.page - b.page);
    const last = tables[tables.length - 1];
    if (!last || this.otherInvoice(tables.map((t) => t.document_header), pairs)) return null;
    // A page that says no number goes on with the invoice of the one before.
    let number: string | undefined;
    const numbers = tables.map((t) => (number = documentNumbers(t.document_header).pop() ?? number));
    for (let i = tables.length - 1; i >= 0; i -= 1) {
      if (numbers[i] && number && numbers[i] !== number) break;
      if (STAGING_IGNORED_TABLE_STATUSES.includes(tables[i].status)) continue;
      const loads = await db.import_staging_rows.count({ where: { ...mine, table_id: tables[i].id, excluded: false } });
      if (loads > 0) return tables[i].id;
    }
    // All the invoice was left out: its data stay with it, in case it comes back.
    return last.id;
  }

  /** Column names of a new table (never overwrites a mapping) and its header. */
  protected async setTableMeta(
    tableId: bigint,
    headers: string[] | null,
    documentHeader: HeaderPairs | null,
    extra: Record<string, unknown> = {},
    db: ImportDb = this.d.prisma,
  ): Promise<void> {
    const current = (await db.import_tables.findFirst({
      where: { id: tableId, run_id: this.runRow.id, store_id: this.runRow.store_id },
      select: { column_map: true, document_header: true },
    })) as { column_map: unknown; document_header: unknown } | null;
    const data: Record<string, unknown> = { ...extra };
    if (headers && (!Array.isArray(current?.column_map) || current!.column_map.length === 0)) {
      data.column_map = json(
        headers.map((header, i) => ({ column_index: i, header, field: null, decided_by: 'llm' })),
      );
    }
    const merged = documentHeader ? mergeDocumentHeader(current?.document_header, documentHeader) : null;
    if (merged) data.document_header = json(merged);
    if (!Object.keys(data).length) return;
    await this.saveTable(tableId, data, db);
  }

  /**
   * Every write of what the file says in a table (`document_header`, headers
   * of `column_map`): only while the run is still `analyzing` at this job's
   * revision. A run cancelled and purged with a call in flight must not get
   * those data back, because the `purged` mark keeps the retention from
   * looking at it again (§4.4).
   */
  protected async saveTable(tableId: bigint, data: Record<string, unknown>, db: ImportDb = this.d.prisma): Promise<void> {
    const updated = await db.import_tables.updateMany({
      where: {
        id: tableId,
        run_id: this.runRow.id,
        store_id: this.runRow.store_id,
        run: { is: { status: 'analyzing', revision: this.runRow.revision } },
      },
      data,
    });
    if ((updated?.count ?? 0) === 0) throw new StopReading({ outcome: 'read' });
  }

  /** The tables a type cut leaves: the ones that were answered, or an empty one. */
  protected cutTables(
    item: WorkItem,
    data: GenericExtractResult,
  ): { table: GenericExtractTable | null; page: number; index: number; table_key: string }[] {
    const answered = (data.tables ?? []).filter((t) => (t.headers ?? []).length || (t.rows ?? []).length);
    const perPage = new Map<number, number>();
    return (answered.length ? answered : [null]).map((table) => {
      const page = table ? this.pageOf(item, table) : item.pages[0];
      const index = perPage.get(page) ?? 0;
      perPage.set(page, index + 1);
      return { table, page, index, table_key: this.tableKeyOf(page, index) };
    });
  }

  /** Type cut (1): the table is deferred / unsupported, the rest excluded. */
  protected async saveCut(
    item: WorkItem,
    entry: ImportAiBatch,
    data: GenericExtractResult,
    masker: ValueMasker,
    cut: { status: 'deferred' | 'unsupported'; kind: string },
  ): Promise<void> {
    const source = item.source;
    const staging = this.runRow as unknown as StagingRunRecord;
    // The rows that came in the only answer are kept and counted (u6-23): they
    // never reach the preview nor load.
    const read = this.cutTables(item, data).map(({ table, ...at }) => ({
      ...at,
      headers: (table?.headers ?? []).map((h) => this.restoreText(h, masker).value),
      rows: table ? this.rowsOf(table, masker, false, null) : [],
    }));
    await this.keepRead(entry, read.flatMap((t) => this.asRead(t.table_key, t.page, t.headers, 0, t.rows)));
    for (const { page, index, table_key, headers, rows } of read) {
      const tableId = await this.d.staging.ensureTable(staging, {
        source_id: source.row.id,
        table_key,
        locator: this.locatorOf(source, page, index),
        layout: 'grid',
      });
      if (tableId === null) throw new StopReading({ outcome: 'read' });
      // No rows in the staging: «<Tipo> · aún no se importa aquí» with the link to today's load.
      await this.setTableMeta(tableId, headers, null, {
        ...(cut.status === 'deferred'
          ? { status: 'deferred', deferred_kind: cut.kind }
          : { status: 'unsupported', unsupported_kind: cut.kind }),
        row_ledger: json(appendReadRows(null, 1, rows.length)),
      });
    }
    entry.status = 'saved';
    delete entry.staged_from;
    this.markPagesDone({ ...item, partial: false });
    const rest = source.pending.filter((p) => !item.pages.includes(p));
    if (rest.length) {
      source.batches.push({
        pages: rest,
        mode: item.mode,
        estimate: 0,
        tokens_in: 0,
        tokens_out: 0,
        calls: 0,
        dedup_id: importAiBatchDedupId(this.runRow.public_id, source.row.id, rest[0], 0),
        status: 'excluded',
        reason: cut.status === 'deferred' ? 'deferred' : 'skipped',
      });
      source.pending = source.pending.filter((p) => !rest.includes(p));
    }
    // Nothing more of this source is asked.
    source.failedSource = true;
    await this.persist(source);
    await this.reportProgress(source.row.id);
  }

  /** The item's pages leave `pages_pending` once their LAST part is saved. */
  protected markPagesDone(item: WorkItem): void {
    const source = item.source;
    source.hasSaved = true;
    if (item.partial) return;
    const done = item.pages.filter((p) => source.pending.includes(p));
    source.pending = source.pending.filter((p) => !item.pages.includes(p));
    source.done += done.length;
    if (item.mode !== 'free_text') {
      this.pagesRead += done.length;
      const pages = this.sourcePages.get(source.row.id);
      if (pages) pages.done = Math.min(pages.total, pages.done + done.length);
    }
  }

  private async failBatch(entry: ImportAiBatch, item: WorkItem, reason: ImportAiBatchReason): Promise<void> {
    const source = item.source;
    entry.status = 'failed';
    entry.reason = reason;
    for (const page of item.pages) {
      if (!source.failed.some((f) => f.page === page)) source.failed.push({ page, code: reason });
    }
    source.pending = source.pending.filter((p) => !item.pages.includes(p));
    await this.persist(source);
  }

  /** Breaker tripped: the item's pages go `failed_ai` without a call. */
  private markProviderDown(item: WorkItem): void {
    const source = item.source;
    source.batches.push({
      pages: [...item.pages],
      mode: item.mode,
      estimate: item.estimate,
      tokens_in: 0,
      tokens_out: 0,
      calls: 0,
      dedup_id: importAiBatchDedupId(this.runRow.public_id, source.row.id, item.batch, 0),
      status: 'failed',
      reason: 'provider_error',
    });
    for (const page of item.pages) {
      if (!source.failed.some((f) => f.page === page)) source.failed.push({ page, code: 'provider_error' });
    }
    source.pending = source.pending.filter((p) => !item.pages.includes(p));
  }

  // ─── Free text plan (chunks known only after the download) ───────────────

  /**
   * Free text (§7.2 «Texto libre»): at most `freeTextMaxChars` per run, in
   * chunks of `freeTextBatchChars` cut at line breaks, read with the same
   * loop. The text never leaves this job unmasked (E2m).
   */
  protected async expandFreeText(item: WorkItem): Promise<WorkItem[]> {
    let buffer: Buffer;
    try {
      buffer = await this.download(item.source);
    } catch (error) {
      if (!(error instanceof SourceUnreadableError)) throw error;
      await this.failSource(item.source, 'file_unreadable', IMPORT_AI_FILE_UNREADABLE_MESSAGE, false);
      return [];
    }
    let raw: string;
    if (isZip(buffer)) {
      // A Word file is stored as `text` (\u00A73.1): its paragraphs are read by
      // the same parser as the sheet lane, never its ZIP bytes.
      const words = await this.docxText(item.source, buffer);
      if (words === null) {
        await this.failSource(item.source, 'file_unreadable', IMPORT_AI_FILE_UNREADABLE_MESSAGE, false);
        return [];
      }
      raw = words;
    } else if (looksBinary(buffer)) {
      // Bytes that are not text never go to the provider.
      await this.failSource(item.source, 'format_unsupported', IMPORT_AI_FORMAT_UNSUPPORTED_MESSAGE, false);
      return [];
    } else {
      raw = buffer.toString('utf8');
    }
    const text = raw.replace(/^\uFEFF/, '').slice(0, IMPORT_LIMITS.freeTextMaxChars);
    const chunks = chunkFreeText(text);
    if (!chunks.length) {
      // Nothing to read: the block is done without a call.
      this.markPagesDone(item);
      await this.persist(item.source);
      return [];
    }
    const accepted = this.estimateOf(item.source.row.id, [1], 0);
    const total = text.length || 1;
    return chunks.map((chunk, i) => ({
      ...item,
      text: chunk,
      batch: i + 1,
      partial: i < chunks.length - 1,
      estimate:
        accepted > 0
          ? Math.ceil((accepted * chunk.length) / total)
          : freeTextBatchTokens(chunk.length),
    }));
  }

  /**
   * Free text of a Word file (its paragraphs; its tables are rows of the
   * sheet lane, not of this reader), through `DocxExtractor` in the parse
   * thread. `null` when the file cannot be parsed.
   */
  private async docxText(source: SourceState, buffer: Buffer): Promise<string | null> {
    try {
      const parts: string[] = [];
      const chunks = new DocxExtractor().extract(
        {
          source_id: source.row.id,
          file_name: 'documento.docx',
          mime: DOCX_MIME,
          format: 'text',
          size_bytes: buffer.length,
          buffer,
        },
        { store_id: this.runRow.store_id, locale: 'es-CO', signal: this.ctx.signal },
      );
      for await (const chunk of chunks) {
        if (chunk.headers?.[0] !== IMPORT_FREE_TEXT_HEADER) continue;
        for (const row of chunk.rows) parts.push(String(row[0] ?? ''));
      }
      return parts.join('\n');
    } catch {
      return null;
    }
  }

  // ─── Persistence ──────────────────────────────────────────────────────────

  private async persistAll(): Promise<void> {
    for (const source of this.sources) await this.persist(source);
  }

  /** The job is the only writer of its sources while the run is `analyzing`. */
  protected async persist(source: SourceState, db: ImportDb = this.d.prisma): Promise<void> {
    const updated = await db.import_sources.updateMany({
      where: {
        id: source.row.id,
        run_id: this.runRow.id,
        store_id: this.runRow.store_id,
        run: { is: { status: 'analyzing', revision: this.runRow.revision } },
      },
      data: {
        ai_batches: json(source.batches),
        pages_pending: source.pending,
        pages_failed_ai: json(source.failed),
        pages_done: source.done,
      },
    });
    if ((updated?.count ?? 0) === 0) throw new StopReading({ outcome: 'read' });
  }

  protected async readUsage(): Promise<UsageJson> {
    const row = (await this.d.prisma.import_runs.findFirst({
      where: { id: this.runRow.id },
      select: { ai_usage: true },
    })) as { ai_usage: unknown } | null;
    return isRecord(row?.ai_usage) ? (row!.ai_usage as UsageJson) : {};
  }

  /** Compare-and-set on the whole `ai_usage` (the classifier keeps its keys). */
  protected async updateUsage(change: (usage: UsageJson) => UsageJson): Promise<void> {
    for (let attempt = 0; attempt < USAGE_CAS_TRIES; attempt++) {
      const row = (await this.d.prisma.import_runs.findFirst({
        where: { id: this.runRow.id },
        select: { ai_usage: true },
      })) as { ai_usage: unknown } | null;
      if (!row) return;
      const before = isRecord(row.ai_usage) ? (row.ai_usage as UsageJson) : {};
      const next = change({ ...before, entries: [...(before.entries ?? [])] });
      const updated = await this.d.prisma.import_runs.updateMany({
        where: {
          id: this.runRow.id,
          ai_usage: { equals: (row.ai_usage ?? {}) as Prisma.InputJsonValue },
        },
        data: { ai_usage: json(next) },
      });
      if ((updated?.count ?? 0) > 0) return;
    }
    throw new Error('IMPORT_AI_USAGE_CONFLICT');
  }

  /** A new acceptance starts its own spend window: `since_consent` = 0. */
  private async startConsentWindow(): Promise<void> {
    const usage = await this.readUsage();
    if (usage.consent_at === this.consent.accepted_at) return;
    await this.updateUsage((u) => ({ ...u, since_consent: 0, consent_at: this.consent.accepted_at }));
  }

  /** One entry per answered attempt; the batch keeps its own tokens. */
  protected async recordUsage(entry: ImportAiBatch, usage: ExtractionUsage): Promise<void> {
    entry.tokens_in += usage.promptTokens;
    entry.tokens_out += usage.completionTokens;
    entry.calls += usage.calls;
    const total = usage.totalTokens || usage.promptTokens + usage.completionTokens;
    await this.updateUsage((u) => ({
      ...u,
      total: (u.total ?? 0) + total,
      llm_tokens: (u.llm_tokens ?? 0) + total,
      since_consent: (u.since_consent ?? 0) + (this.countsForConsent ? total : 0),
      entries: [
        ...(u.entries ?? []),
        {
          dedup_id: entry.dedup_id,
          call_id: randomUUID(),
          lane: 'llm',
          tokens_in: usage.promptTokens,
          tokens_out: usage.completionTokens,
          total_tokens: total,
        },
      ],
    }));
  }

  /**
   * §8.2 orphan batch: a batch left `in_flight` by a crashed job. If its
   * answer was not recorded, its estimate goes to `since_consent` (marked
   * estimated) so the spend cap is not short; then it is asked again with
   * the next attempt.
   */
  private async recoverOrphans(): Promise<void> {
    const usage = await this.readUsage();
    const known = new Set((usage.entries ?? []).map((e) => e.dedup_id));
    for (const source of this.sources) {
      const orphans = source.batches.filter((b) => b.status === 'in_flight');
      if (!orphans.length) continue;
      const missing = orphans.filter((b) => !known.has(b.dedup_id));
      if (missing.length) {
        await this.updateUsage((u) => ({
          ...u,
          since_consent: (u.since_consent ?? 0) + missing.reduce((s, b) => s + (b.estimate ?? 0), 0),
          estimated_tokens:
            (u.estimated_tokens ?? 0) + missing.reduce((s, b) => s + (b.estimate ?? 0), 0),
          has_estimates: true,
          entries: [
            ...(u.entries ?? []),
            ...missing.map((b) => ({
              dedup_id: b.dedup_id,
              call_id: 'orphan',
              lane: 'llm' as const,
              tokens_in: 0,
              tokens_out: 0,
              total_tokens: b.estimate ?? 0,
              estimated: true,
            })),
          ],
        }));
      }
      // Rows it staged before dying are deleted: the retry writes the new
      // answer, never on top of a half-written one (no duplicated rows).
      for (const orphan of orphans) await this.dropStagedRows(source, orphan as BatchEntry);
      // Its trace stays in `ai_usage`; the batch is asked again (its pages
      // are still pending), so the orphan entry leaves `ai_batches`.
      source.batches = source.batches.filter((b) => b.status !== 'in_flight');
      await this.persist(source);
    }
  }

  /**
   * What an orphan batch wrote (`staged_from`): its rows, the tables it opened
   * and the data it gave to a table of an earlier page. One batch is in flight
   * per run, so nothing else wrote there since.
   */
  private dropStagedRows(source: SourceState, orphan: BatchEntry): Promise<void> {
    const mine = { run_id: this.runRow.id, store_id: this.runRow.store_id };
    return dropHalfBatch(this.d.prisma, mine, { id: source.row.id, ai_batches: source.batches }, orphan);
  }

  /** Next attempt of a batch: one more than any attempt seen for it. */
  private async nextAttempt(sourceId: number, batch: number): Promise<number> {
    const usage = await this.readUsage();
    const source = this.sources.find((s) => s.row.id === sourceId);
    return nextAiBatchAttempt(this.runRow.public_id, sourceId, batch, usage, source?.batches);
  }

  // ─── Stops ────────────────────────────────────────────────────────────────

  /**
   * (2) Spend cap: back to `needs_input/ai_consent` with a new estimate of
   * the pending accepted pages only, priced with the average per page
   * observed in this run («Leímos 18 de 40 páginas»).
   */
  private async stopForNewConsent(): Promise<never> {
    await this.classifyRead();
    await this.d.staging.checkDocuments(this.runRow as unknown as StagingRunRecord);
    const estimate = this.pendingEstimate();
    const work: ImportAiWork[] = this.sources
      .filter((s) => !s.failedSource && s.pending.length)
      .map((s) => ({
        source_id: s.row.id,
        kind: s.kind === 'pdf' ? 'pdf_image_pages' : s.kind === 'photo' ? 'photo' : 'free_text',
        pages: [...s.pending],
      }));
    await this.persistAll();
    await this.d.runWriter.finish(
      { id: this.runRow.id, revision: this.runRow.revision },
      {
        status: 'needs_input',
        needs_input_reason: 'ai_consent',
        ai_work: work,
        stage_progress: this.progress,
      },
      { lane: 'ai', pending_estimate: estimate, replace_consent: { observed: this.consent } },
    );
    throw new StopReading({ outcome: 'paused' });
  }

  /** The pages read before a stop get their module, or its question, like at the end. */
  private async classifyRead(): Promise<void> {
    if (!this.d.aiTables) return;
    await this.persistAll();
    await this.d.aiTables.classifyStopped(this.runRow as unknown as StagingRunRecord);
  }

  /** Estimate of every pending page, from the observed average per page. */
  pendingEstimate(): ImportAiEstimate {
    let tokensRead = 0;
    let pagesRead = 0;
    for (const source of this.sources) {
      for (const b of source.batches) {
        if (b.status !== 'saved' || b.mode === 'free_text' || b.mode === 'reread') continue;
        tokensRead += b.tokens_in + b.tokens_out;
        pagesRead += b.pages.length;
      }
    }
    const average = pagesRead > 0 ? Math.ceil(tokensRead / pagesRead) : null;
    const bySource = this.sources
      .filter((s) => !s.failedSource && s.pending.length)
      .map((s) => ({
        source_id: s.row.id,
        pages: s.pending.map((n) => ({
          n,
          mode: s.kind === 'free_text' ? 'free_text' : s.kind === 'photo' ? 'strip' : 'image',
          tokens: average ?? this.estimateOf(s.row.id, [n], IMPORT_AI_TOKENS_PER_IMAGE_PAGE),
        })),
      }));
    const tokens = bySource.reduce((sum, s) => sum + s.pages.reduce((x, p) => x + p.tokens, 0), 0);
    const withMargin = Math.ceil(tokens * 1.2);
    const old = this.consent.estimate;
    return {
      tokens,
      tokens_with_margin: withMargin,
      plan_month_percent:
        old?.plan_month_percent != null && old.tokens_with_margin > 0
          ? Math.round((old.plan_month_percent * withMargin) / old.tokens_with_margin * 100) / 100
          : null,
      by_source: bySource,
    };
  }

  private async pause(reason: ImportAiPauseReason, resetsAt: string | null): Promise<never> {
    await this.persistAll();
    // What was read before the pause can be reviewed already.
    await this.classifyRead();
    await this.d.staging.checkDocuments(this.runRow as unknown as StagingRunRecord);
    await this.d.pauser.pause(
      { id: this.runRow.id, revision: this.runRow.revision },
      reason,
      { resets_at: resetsAt, stage_progress: this.progress },
    );
    throw new StopReading({ outcome: 'paused' });
  }

  /**
   * The source failed as a whole (HEIC, unreadable object, class not read,
   * AI configuration): nothing more of it is asked; the rest of the run goes
   * on (§7.2). Its pages stay pending («Escribir a mano» removes them,
   * u2-04); HEIC and `format_unsupported` are not planned again by a later
   * job, the others are (a fixed config or a transient S3 error).
   */
  protected async failSource(
    source: SourceState,
    code: SourceFailureCode,
    message: string,
    alert: boolean | string,
  ): Promise<void> {
    source.failedSource = true;
    source.staleFailure = false;
    await this.persist(source);
    await this.updateSourceFailures((others) => [
      ...others,
      { source_id: source.row.id, code, message },
    ], source.row.id);
    if (alert === true) {
      this.alertOnce(IMPORT_AI_CONFIG_ERROR_ALERT, 'Error de configuración de la IA del importador');
    } else if (typeof alert === 'string') {
      this.alertOnce(IMPORT_AI_CONFIG_ERROR_ALERT, 'Error inesperado en la lectura con IA del importador', {
        severity: 'warning',
        error_name: alert,
        cause: 'unexpected',
      });
    } else if (code === 'file_unreadable') {
      this.d.logger.warn(
        JSON.stringify({ event: 'import_ai_source_unreadable', store_id: this.runRow.store_id, public_id: this.runRow.public_id }),
      );
    }
  }

  /**
   * A later job read the source that an earlier one failed with a retryable
   * code: its entry leaves `error_detail.sources`, so the view stops showing
   * the source `failed` with «Escribir a mano».
   */
  private async clearStaleFailure(source: SourceState): Promise<void> {
    if (!source.staleFailure) return;
    source.staleFailure = false;
    await this.updateSourceFailures((others) => others, source.row.id);
  }

  /**
   * Rewrites `error_detail.sources` (CAS on the whole JSON): drops the entry
   * of `sourceId` and lets `next` add what it needs.
   */
  protected async updateSourceFailures(
    next: (others: unknown[]) => unknown[],
    sourceId: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < USAGE_CAS_TRIES; attempt++) {
      const row = (await this.d.prisma.import_runs.findFirst({
        where: { id: this.runRow.id },
        select: { error_detail: true },
      })) as { error_detail: unknown } | null;
      if (!row) return;
      const detail = isRecord(row.error_detail) ? { ...row.error_detail } : {};
      const list = Array.isArray(detail.sources) ? [...(detail.sources as unknown[])] : [];
      const others = list.filter((s) => !(isRecord(s) && s.source_id === sourceId));
      detail.sources = next(others);
      const updated = await this.d.prisma.import_runs.updateMany({
        where: {
          id: this.runRow.id,
          ...(row.error_detail == null
            ? {}
            : { error_detail: { equals: row.error_detail as Prisma.InputJsonValue } }),
        },
        data: { error_detail: json(detail) },
      });
      if ((updated?.count ?? 0) > 0) return;
    }
  }

  private readonly alerted = new Set<string>();

  /** Platform alert with `store_id` and `public_id` only (no page data). */
  protected alertOnce(
    errorType: string,
    title: string,
    extra: { severity?: PlatformAlertSeverity; error_name?: string; cause?: 'unexpected' } = {},
  ): void {
    if (this.alerted.has(errorType)) return;
    this.alerted.add(errorType);
    this.d.logger.warn(
      JSON.stringify({
        event: errorType,
        store_id: this.runRow.store_id,
        public_id: this.runRow.public_id,
        ...(extra.error_name ? { error_name: extra.error_name } : {}),
        ...(extra.cause ? { cause: extra.cause } : {}),
      }),
    );
    try {
      this.d.alerts?.capture({
        source: 'job',
        process: `cola import-analyze-ai · ${IMPORT_DOCUMENT_EXTRACT_APP_KEY}`,
        errorType,
        severity: extra.severity ?? 'critical',
        title,
        details: {
          public_id: this.runRow.public_id,
          ...(extra.error_name ? { error_name: extra.error_name } : {}),
          ...(extra.cause ? { cause: extra.cause } : {}),
        },
        storeId: this.runRow.store_id,
        organizationId: this.runRow.organization_id,
        groupKey: [errorType, this.runRow.public_id].join('|'),
      });
    } catch {
      // capture() never throws; defensive only.
    }
  }

  /**
   * The `reading` stage of the whole lane (pages read / to read of the run:
   * the percentage), with the source in progress and ITS pages read / to
   * read in this job (u2-09: `import.progress.source_id`, `pages_done`,
   * `pages_total` → «Leyendo la página N de M» live on the stream).
   */
  protected async reportProgress(sourceId?: number): Promise<void> {
    const pages = sourceId !== undefined ? this.sourcePages.get(sourceId) : undefined;
    const reading: StageProgress = {
      stage: 'reading',
      phase: 'analysis',
      status: 'running',
      unit: 'pages',
      done: this.pagesRead,
      total: this.pagesToRead,
      ...(sourceId !== undefined && { source_id: sourceId }),
      ...(pages && pages.total > 0 && { pages_done: pages.done, pages_total: pages.total }),
      message: 'Leyendo con IA',
    };
    const others = this.progress.filter((p) => p.stage !== 'reading');
    this.progress = [reading, ...others];
    const saved = await this.ctx.report(this.progress);
    if (!saved) throw new StopReading({ outcome: 'read' });
  }
}

/** One registered batch of the reread and the pages it still has to read. */
interface RereadUnit {
  source: SourceState;
  entry: ImportAiBatch;
}

/** The answer to one part of a batch (its pages, some strips, a text chunk). */
interface RereadAnswer {
  item: WorkItem;
  data: GenericExtractResult;
  masker: ValueMasker;
  truncated: boolean;
}

/** A table of a page as it will be staged, joined from every part. */
interface RereadTable {
  headers: string[];
  rows: ReadRow[];
}

/** A page read again: its new tables, written, and the ones they will replace. */
interface PageSwap {
  page: number;
  tables: RereadTable[];
  created: bigint[];
  old: StagedPageTable[];
  /** Position in `created` of the table that continues each old one. */
  next: (number | null)[];
  /** Old tables that stay with the rows of other pages. */
  kept: bigint[];
  /** The rows of its new tables as they were read. */
  read: ImportReadRow[];
  /** Data of a page without tables: they go with the lines read before it. */
  header: HeaderPairs | null;
}

/** A batch replaces at most the rows of two pages. */
const REREAD_COMMIT_TIMEOUT_MS = 30_000;

type RereadAsk =
  | { kind: 'answer'; data: GenericExtractResult; truncated: boolean }
  | { kind: 'split'; items: WorkItem[] }
  | { kind: 'failed'; reason: ImportAiBatchReason }
  /** The store's AI stopped or the app is misconfigured: nothing more is asked. */
  | { kind: 'halt' };

/** Cards that point to a column of the replaced table (as `obsoleteColumns`). */
const COLUMN_DECISION_KINDS = ['column', 'column_movement', 'relation', 'format'];

/**
 * «Volver a leer páginas» (u4-06, §7.6): reads the `reread` batches that
 * `PageRereadService` registered with this acceptance, 2 pages at a time with
 * the same loop, masking, charge and doubts as the first reading.
 *
 * What changes: the rows of a page are replaced only once its new answer is
 * in hand and has rows. A page that could not be read again (provider down,
 * cut answer, no balance, ceiling) keeps what it had, and the run always goes
 * back to review: a reread never ends `failed`, never asks for a new consent
 * and never pauses the import, because the preview was already usable. What
 * this job cannot finish, and a worker that dies, are of
 * `ImportRereadRescueService`.
 *
 * Ceiling: the reread's own estimate × 1,2, over the tokens of its batches;
 * they add to the run's spend but not to `since_consent`.
 */
class RereadJob extends ReadJob {
  protected override readonly countsForConsent = false;
  private halted = false;
  /** Between the parts of one batch: its paid answers are not dropped by the deadline. */
  private inBatch = false;
  private providerErrors = 0;
  /** Tables to validate again once the batch is recorded. */
  private readonly touched = new Set<bigint>();
  /** With the last table of a batch, the other pages of the documents it changed (u4-07). */
  private readonly regrouped = new Map<bigint, readonly bigint[]>();
  /** New tables of pages nobody ever classified and without another page to follow (u5-43). */
  private readonly unclassified = new Set<bigint>();
  /** Something written could not be put in order here: the rescue does it from what is stored. */
  private unclosed = false;

  constructor(
    reader: GenericDocumentExtractor,
    ctx: ImportAiLaneReadContext,
    private readonly acceptedAt: string,
  ) {
    super(reader, ctx);
  }

  override async run(): Promise<ImportAiLaneReadResult> {
    try {
      const units = (await this.steady('plan', () => this.loadUnits())) ?? [];
      await this.reportProgress(units[0]?.source.row.id);
      for (const [i, unit] of units.entries()) {
        if (this.halted || this.unclosed) break;
        if (unit.source.failedSource) continue;
        await this.checkpoint();
        this.inBatch = true;
        try {
          await this.readUnit(unit);
        } finally {
          this.inBatch = false;
        }
        if (unit.source.failedSource || !units.slice(i + 1).some((u) => u.source === unit.source)) {
          await this.release(unit.source.row.id);
        }
      }
    } catch (error) {
      // Deadline: the same job goes on with the batches still registered.
      // Cancelled: the run is no longer this job's.
      if (error instanceof StopReading) throw error;
      this.d.logger.error(
        `[ImportReread] run=${this.runRow.public_id} stopped: ${(error as Error)?.message ?? error}`,
      );
    }
    if (!this.unclosed) {
      await this.classifyNew();
      await this.settle();
    }
    if (this.unclosed) throw new Error('IMPORT_REREAD_NOT_CLOSED');
    // Not counted now: the cap is checked again before confirming.
    const moved = await this.steady('row limit', () =>
      this.d.staging.closeAiRead(this.runRow as unknown as StagingRunRecord),
    );
    // The closing is what asks the module of a page nobody classified: without it, the rescue does.
    if (moved === undefined && this.unclassified.size) throw new Error('IMPORT_REREAD_NOT_CLOSED');
    return moved ? { outcome: 'paused' } : { outcome: 'read' };
  }

  /**
   * A page that left no table in the first reading was never classified: it
   * goes through the cascade once, like the others did, with the module the
   * import came from. What it cannot decide asks its module when the read
   * closes (`closeAiRead`). Also the pages a cut job had already saved
   * (`to_classify`): the ones it got to classify say so in their table. The
   * pages that had a module, an answer or a card are not here: nothing is
   * classified, nor charged, twice.
   */
  private async classifyNew(): Promise<void> {
    const { aiTables } = this.d;
    if (!this.unclassified.size || !aiTables) return;
    try {
      await aiTables.classify(this.runRow as unknown as StagingRunRecord, {
        checkpoint: async () => {
          if (await this.ctx.isCancelled()) throw new StopReading({ outcome: 'read' });
        },
      });
    } catch (error) {
      if (error instanceof StopReading) throw error;
      this.d.logger.error(
        `[ImportReread] run=${this.runRow.public_id} new pages not classified: ${(error as Error)?.message ?? error}`,
      );
    }
    // Their rows were validated without a module.
    for (const id of this.unclassified) this.touched.add(id);
  }

  /**
   * A step of the closing, tried twice; `undefined` when it cannot be done.
   * It never throws (but for a run that is no longer this job's), so one step
   * that fails does not leave the others undone.
   */
  private async steady<T>(label: string, step: () => Promise<T>): Promise<T | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await step();
      } catch (error) {
        if (error instanceof StopReading) throw error;
        this.d.logger.error(
          `[ImportReread] run=${this.runRow.public_id} ${label} (${attempt}/2): ${(error as Error)?.message ?? error}`,
        );
        if (attempt >= 2) return undefined;
      }
    }
  }

  protected override async checkpoint(): Promise<void> {
    if (!this.inBatch) return super.checkpoint();
    if (await this.ctx.isCancelled()) throw new StopReading({ outcome: 'read' });
  }

  // ─── Plan ─────────────────────────────────────────────────────────────────

  private async loadUnits(): Promise<RereadUnit[]> {
    const rows = (await this.d.prisma.import_sources.findMany({
      where: { run_id: this.runRow.id },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        s3_key: true,
        format_class: true,
        mime: true,
        storage_status: true,
        pages_total: true,
        pages_done: true,
        pages_pending: true,
        pages_failed_ai: true,
        ai_batches: true,
      },
    })) as (SourceRow & { storage_status: string })[];
    await this.loadUnclassified(rows);
    const failures = await this.sourceFailuresBefore();
    const units: RereadUnit[] = [];
    const bySource: ImportAiEstimate['by_source'] = [];
    for (const row of rows) {
      const batches = asBatches(row.ai_batches);
      const mine = batches.filter((b) => this.isMine(b));
      if (!mine.length) continue;
      const kind = sourceKindOf(row.format_class);
      const source: SourceState = {
        row,
        kind,
        batches,
        pending: [...(row.pages_pending ?? [])],
        failed: asFailed(row.pages_failed_ai),
        done: row.pages_done ?? 0,
        hasSaved: batches.some((b) => b.status === 'saved'),
        failedSource: row.storage_status !== 'stored' || kind === 'unsupported',
        staleFailure: failures.retryable.has(row.id) || failures.final.has(row.id),
      };
      this.sources.push(source);
      const open = mine.filter((b) => b.status === 'in_flight');
      const pages = open.flatMap((b) => b.pages);
      this.planned.set(row.id, pages);
      this.sourcePages.set(row.id, { done: 0, total: pages.length });
      this.pagesToRead += pages.length;
      bySource.push({
        source_id: row.id,
        pages: open.flatMap((b) =>
          b.pages.map((n) => ({ n, mode: 'reread', tokens: Math.ceil(b.estimate / b.pages.length) })),
        ),
      });
      units.push(...open.map((entry) => ({ source, entry })));
    }
    const tokens = this.registered().reduce((sum, b) => sum + b.estimate, 0);
    const ceiling = Math.ceil(tokens * 1.2);
    this.consent = {
      mode: 'range',
      accepted_by: units[0]?.entry.accepted_by ?? this.runRow.user_id,
      accepted_at: this.acceptedAt,
      estimate: { tokens, tokens_with_margin: ceiling, plan_month_percent: null, by_source: bySource },
      accepted_estimate: { tokens_with_margin: ceiling },
      provider_note: null,
    };
    return units;
  }

  /** What this same reread saved and did not get to classify, if its job was cut (u5-59). */
  private async loadUnclassified(rows: readonly SourceRow[]): Promise<void> {
    const ids = rows.flatMap((row) =>
      asBatches(row.ai_batches).flatMap((b: ImportRereadBatch) => (this.isMine(b) ? (b.to_classify ?? []).map(BigInt) : [])),
    );
    if (!ids.length) return;
    const tables = (await this.d.prisma.import_tables.findMany({
      where: { run_id: this.runRow.id, id: { in: ids } },
      select: { id: true, decided_by: true },
    })) as { id: bigint; decided_by: unknown }[];
    tables.filter((t) => !isStagingTableReplaced(t)).forEach((t) => this.unclassified.add(t.id));
  }

  private isMine(batch: ImportAiBatch): boolean {
    return batch.mode === 'reread' && batch.accepted_at === this.acceptedAt;
  }

  private registered(): ImportAiBatch[] {
    return this.sources.flatMap((s) => s.batches.filter((b) => this.isMine(b)));
  }

  /** The next call would pass the ceiling, or the store has no balance left. */
  private async mustStop(estimate: number): Promise<boolean> {
    const spent = this.registered().reduce((sum, b) => sum + b.tokens_in + b.tokens_out, 0);
    if (spent + estimate > this.consent.accepted_estimate.tokens_with_margin) return true;
    return !(await this.d.pool.check(this.runRow.store_id)).allowed;
  }

  // ─── One batch ────────────────────────────────────────────────────────────

  private async readUnit({ source, entry }: RereadUnit): Promise<void> {
    const answers: RereadAnswer[] = [];
    const failed = new Map<number, ImportAiBatchReason>();
    const queue = await this.partsOf(source, entry);
    if (queue === null) return;

    while (queue.length) {
      const item = queue.shift() as WorkItem;
      // A photo or a text is one page: with a part lost, the rest is not paid.
      if (item.pages.every((p) => failed.has(p))) continue;
      await this.checkpoint();
      if (await this.mustStop(item.estimate)) {
        this.halted = true;
        // Nothing asked: the batch leaves as if it had not been registered.
        if (entry.calls === 0) return;
        item.pages.forEach((p) => failed.set(p, 'skipped'));
        continue;
      }
      const pages = await this.prepareOrFail(item);
      if (!pages) return;
      const masker = new ValueMasker();
      const messages = this.messagesFor(item, pages, masker, this.headersOf(source, answers));
      this.batchIndex += 1;
      const asked = await this.ask(entry, item, messages);
      if (asked.kind === 'split') queue.unshift(...asked.items);
      else if (asked.kind === 'answer') {
        answers.push({ item, data: asked.data, masker, truncated: asked.truncated });
      } else {
        if (asked.kind === 'halt') this.halted = true;
        if (asked.kind === 'halt' && entry.calls === 0) return;
        const reason = asked.kind === 'failed' ? asked.reason : 'skipped';
        item.pages.forEach((p) => failed.set(p, reason));
      }
    }

    const first = answers[0];
    const cut = first && !failed.size && !source.hasSaved ? cutKindOf(first.data.document_kind) : null;
    if (cut && !(await this.hasTables(source.row.id))) {
      await this.cutSource(source, entry, first, cut);
      return this.clearReadFailure(source, entry);
    }

    const swaps: PageSwap[] = [];
    let broken: { error: unknown } | null = null;
    for (const page of entry.pages) {
      if (failed.has(page)) continue;
      try {
        const swap = await this.stagePage(source, entry, page, answers);
        if (typeof swap === 'string') failed.set(page, swap);
        else swaps.push(swap);
      } catch (error) {
        if (error instanceof StopReading) {
          await this.discard(swaps.flatMap((s) => s.created));
          throw error;
        }
        broken = { error };
        break;
      }
    }
    if (this.unclosed) return;
    await this.commitBatch(source, entry, swaps, failed, answers.some((a) => a.truncated));
    // The pages already in hand are kept; the reread stops here.
    if (broken) throw broken.error;
    if (this.unclosed) return;
    await this.clearReadFailure(source, entry);
    // After the batch is recorded: a failure here never loses a paid answer.
    await this.prepareTouched();
    await this.reportProgress(source.row.id);
  }

  /** A file that had failed as a whole and now was read is no longer shown as failed. */
  private async clearReadFailure(source: SourceState, entry: ImportAiBatch): Promise<void> {
    if (!source.staleFailure || entry.status !== 'saved') return;
    const cleared = await this.steady(`source=${source.row.id} failure`, async () => {
      await this.updateSourceFailures((others) => others, source.row.id);
      return true;
    });
    if (cleared) source.staleFailure = false;
  }

  /**
   * Validates the tables a batch changed. One that fails stays for the end
   * and does not stop the rest.
   */
  private async prepareTouched(): Promise<void> {
    const run = this.runRow as unknown as StagingRunRecord;
    for (const id of [...this.touched]) {
      try {
        await this.d.staging.prepareTable(run, id, undefined, this.regrouped.get(id));
        this.touched.delete(id);
      } catch (error) {
        if (error instanceof StopReading) throw error;
        this.d.logger.error(
          `[ImportReread] run=${this.runRow.public_id} table=${id} not validated: ${(error as Error)?.message ?? error}`,
        );
      }
    }
  }

  /** Modules a table can go to, and leaving it out (the options of a `target` card). */
  private targetOptions(): { value: string; label: string }[] {
    return importTargetChoices(this.d.catalog ?? { list: () => [] });
  }

  /** The parts of a batch: its pages, a photo, or the chunks of a text. */
  private async partsOf(source: SourceState, entry: ImportAiBatch): Promise<WorkItem[] | null> {
    const item: WorkItem = {
      source,
      pages: [...entry.pages],
      mode: source.kind === 'free_text' ? 'free_text' : 'image',
      batch: entry.pages[0],
      estimate: entry.estimate,
    };
    if (source.kind === 'free_text') {
      const chunks = await this.expandFreeText(item);
      return source.failedSource ? null : chunks;
    }
    if (source.kind === 'photo') {
      if (!(await this.prepareOrFail(item))) return null;
      item.estimate = entry.estimate;
    }
    return [item];
  }

  /** Columns a later part of the same photo or text must keep. */
  private headersOf(source: SourceState, answers: RereadAnswer[]): string[] | null {
    if (source.kind === 'pdf' || !answers.length) return null;
    return this.tablesOf(1, answers)[0]?.headers ?? null;
  }

  /**
   * Written before each call: from here on, if this process dies or the
   * answer's spend cannot be recorded, the call counts by its estimate.
   */
  private async recordAsk(entry: ImportRereadBatch, item: WorkItem): Promise<void> {
    entry.staged_from ??= [];
    entry.asked = { before: recordedCalls(await this.readUsage(), entry.dedup_id), estimate: item.estimate };
    try {
      await this.persist(item.source);
    } catch (error) {
      // Not asked: nothing to count.
      delete entry.asked;
      throw error;
    }
  }

  private async ask(
    entry: ImportRereadBatch,
    item: WorkItem,
    messages: AIMessage[],
    retried = false,
  ): Promise<RereadAsk> {
    let result: { data: GenericExtractResult; usage: ExtractionUsage };
    await this.recordAsk(entry, item);
    try {
      result = await this.extract(item, messages);
    } catch (error) {
      const usage = error instanceof AiExtractionError ? error.usage : undefined;
      if (usage && (usage.totalTokens > 0 || usage.promptTokens > 0 || usage.completionTokens > 0)) {
        await this.recordUsage(entry, usage);
      } else if (usage) {
        entry.calls += usage.calls;
      }
      // Answered without charge: from now on, if this process dies (waiting to
      // ask again, or before the next save), nobody adds its estimate.
      entry.asked = null;
      await this.steady('failed call', () => this.persist(item.source));
      const failure = classifyBatchFailure(error);
      if (failure.kind !== 'provider_error') this.providerErrors = 0;
      switch (failure.kind) {
        case 'pause':
          return { kind: 'halt' };
        case 'config':
          await this.failSource(item.source, 'ai_config_error', IMPORT_AI_CONFIG_ERROR_MESSAGE, true);
          return { kind: 'halt' };
        case 'unexpected':
          await this.failSource(item.source, 'ai_config_error', IMPORT_AI_CONFIG_ERROR_MESSAGE, failure.name);
          return { kind: 'failed', reason: 'provider_error' };
        case 'rate_limited':
          if (retried) return { kind: 'failed', reason: 'rate_limited' };
          await this.waitOrStop(IMPORT_AI_RATE_LIMIT_RETRY_MS);
          return this.ask(entry, item, messages, true);
        case 'invalid':
          return { kind: 'failed', reason: 'invalid_output' };
        case 'provider_error':
          this.providerErrors += 1;
          if (this.providerErrors >= IMPORT_AI_PROVIDER_BREAKER) {
            this.halted = true;
            this.alertOnce(IMPORT_AI_PROVIDER_DOWN_ALERT, 'Proveedor de IA caído en lecturas del importador');
          }
          return { kind: 'failed', reason: 'provider_error' };
        case 'truncated': {
          const items = splitTruncated(item);
          if (items) return { kind: 'split', items };
          const data = salvageTruncatedJson((error as AiExtractionError).response?.content);
          return data ? { kind: 'answer', data, truncated: true } : { kind: 'failed', reason: 'truncated' };
        }
      }
    }
    this.providerErrors = 0;
    await this.recordUsage(entry, result.usage);
    delete entry.asked;
    return { kind: 'answer', data: result.data, truncated: false };
  }

  // ─── Replacement ──────────────────────────────────────────────────────────

  /** Tables of a page over every part: same columns → one table (`targetOf`). */
  private tablesOf(page: number, answers: RereadAnswer[]): RereadTable[] {
    const out: RereadTable[] = [];
    for (const { item, data, masker, truncated } of answers) {
      const used = new Set<RereadTable>();
      for (const table of data.tables ?? []) {
        if (!(table.headers ?? []).length && !(table.rows ?? []).length) continue;
        if (this.pageOf(item, table) !== page) continue;
        const headers = (table.headers ?? []).map((h) => this.restoreText(h, masker).value);
        const same = out.find((t) => !used.has(t) && alignHeaders(t.headers, headers) !== null);
        const target = same ?? { headers, rows: [] };
        if (!same) out.push(target);
        used.add(target);
        target.rows.push(...this.rowsOf(table, masker, truncated, same ? alignHeaders(same.headers, headers) : null));
      }
    }
    return out;
  }

  /** The data of the document each part said about this page, joined. */
  private headerOfPage(page: number, answers: RereadAnswer[]): HeaderPairs | null {
    let joined: unknown = null;
    for (const { item, data, masker } of answers) {
      const first = (data.tables ?? []).find((t) => (t.headers ?? []).length || (t.rows ?? []).length);
      const pairs = this.headersByPage(item, data, masker, first ? this.pageOf(item, first) : item.pages[0]).get(page);
      if (pairs) joined = mergeDocumentHeader(joined, pairs) ?? joined;
    }
    return joined as HeaderPairs | null;
  }

  /**
   * Writes the new answer of a page next to its rows, which stay until the
   * whole batch changes places ({@link commitBatch}). What it is about to
   * write is recorded first (`staged_from`): a process that dies here leaves
   * tables the rescue recognizes and drops. A reason instead of a swap: the
   * answer is worse than what the page has (a cut one, or without rows) and
   * nothing changes.
   */
  private async stagePage(
    source: SourceState,
    entry: ImportAiBatch,
    page: number,
    answers: RereadAnswer[],
  ): Promise<PageSwap | 'truncated' | 'invalid_output'> {
    const mine = answers.filter((a) => a.item.pages.includes(page));
    const tables = this.tablesOf(page, mine);
    // One that lost its rows with its page was not left out for what it is: the
    // page is read again to load it.
    const old = (await stagedTablesOfPages(this.d.prisma, this.runRow.id, source.row.id, new Set([page]))).map((found) =>
      isEmptiedTable(found.table)
        ? { ...found, table: { ...found.table, status: 'ready', decided_by: withoutEmptied(found.table.decided_by) } }
        : found,
    );
    const hadRows = old.some((t) => t.rows.length > 0);
    const readRows = tables.reduce((sum, t) => sum + t.rows.length, 0);
    if (hadRows && mine.some((a) => a.truncated)) return 'truncated';
    if (hadRows && readRows === 0) return 'invalid_output';
    const header = this.headerOfPage(page, mine);
    // Nothing to put in its place: its data go with the lines read before it.
    if (!tables.length) return { page, tables, old: [], next: [], created: [], kept: [], read: [], header };

    const staging = this.runRow as unknown as StagingRunRecord;
    const matched = matchRereadTables(
      old.map(({ table }) => ({
        headers: fileHeaders(table),
        ignored: STAGING_IGNORED_TABLE_STATUSES.includes(table.status),
        choice: choiceOf(table),
      })),
      tables.map((table) => table.headers),
    );
    const siblings = old.length ? [] : await this.siblingTables(source, entry);
    const neverClassified = !!this.d.aiTables && (await this.isUnseen(old));
    /** New table that continues the old one, if any. */
    const next = old.map((_, j) => matched.indexOf(j)).map((i) => (i < 0 ? null : i));
    const headed = old.findIndex((t) => t.table.document_header != null);
    const headerAt = (headed < 0 ? null : next[headed]) ?? 0;
    const documentHeader = this.mergedHeader(header, old[headed]?.table.document_header ?? null);
    const payroll = old.some((t) => t.table.is_payroll);

    const taken = new Set(
      (
        (await this.d.prisma.import_tables.findMany({
          where: { run_id: this.runRow.id, source_id: source.row.id },
          select: { table_key: true },
        })) as { table_key: string }[]
      ).map((t) => t.table_key),
    );
    const keys = tables.map(() => {
      let k = 0;
      while (taken.has(this.tableKeyOf(page, k))) k += 1;
      taken.add(this.tableKeyOf(page, k));
      return this.tableKeyOf(page, k);
    });
    entry.staged_from = [...(entry.staged_from ?? []), ...keys.map((table_key) => ({ table_key, after: 0 }))];
    await this.persist(source);

    const swap: PageSwap = { page, tables, old, next, created: [], kept: [], read: [], header: null };
    try {
      let rowInPage = 0;
      for (const [i, table] of tables.entries()) {
        const table_key = keys[i];
        const id = await this.d.staging.ensureTable(staging, {
          source_id: source.row.id,
          table_key,
          locator: this.locatorOf(source, page, i),
          layout: 'grid',
        });
        if (id === null) throw new StopReading({ outcome: 'read' });
        swap.created.push(id);
        swap.read.push(...this.asRead(table_key, page, table.headers, 0, table.rows));
        const from = matched[i] === null ? siblingOf(siblings, table.headers) : old[matched[i] as number].table;
        const { status, ...inherited } = this.inherited(from, table.headers, table.rows);
        const ignored = typeof status === 'string' && STAGING_IGNORED_TABLE_STATUSES.includes(status);
        await this.saveTable(id, {
          ...inherited,
          // Not loadable until its batch changes places and it is validated.
          status: ignored ? status : 'rereading',
          // Without a clear origin the page still asks for the payroll permission.
          ...(matched[i] === null && payroll ? { is_payroll: true } : {}),
          ...(i === headerAt && documentHeader ? { document_header: json(documentHeader) } : {}),
          row_ledger: json(appendReadRows(null, 1, table.rows.length)),
        });
        const rows = table.rows.map((row, r) => ({
          ...row,
          row_number: r + 1,
          page,
          row_in_page: rowInPage + r + 1,
        }));
        rowInPage += rows.length;
        const written = await this.d.staging.writeRows(staging, { id, source_id: source.row.id, table_key }, rows);
        // The staging writes nothing once the run left `analyzing`.
        if (written < rows.length) throw new StopReading({ outcome: 'read' });
        if (inherited.target_key || ignored) continue;
        if (neverClassified && !(from && isClassified(from))) this.unclassified.add(id);
        else await this.d.staging.askTarget(staging, id, this.targetOptions());
      }
    } catch (error) {
      await this.discard(swap.created);
      throw error;
    }
    return swap;
  }

  /**
   * Neither the cascade nor the person ever said, or was asked, where the page
   * goes. One question speaks for all the pages of its group, and one that was
   * withdrawn (its pages were left out) was asked all the same (u5-43), also
   * when its card left with the rows of a page half read (`wasTargetAsked`).
   */
  private async isUnseen(old: readonly StagedPageTable[]): Promise<boolean> {
    if (old.some(({ table }) => table.target_key || isClassified(table) || wasTargetAsked(table) || STAGING_IGNORED_TABLE_STATUSES.includes(table.status))) return false;
    if (!old.length) return true;
    const tables = (await this.d.prisma.import_tables.findMany({
      where: { run_id: this.runRow.id },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
    const group = old.flatMap(({ table }) => [table.id, ...aiTablePeers(tables, table).map((t) => t.id)]);
    const asked = await this.d.prisma.import_decisions.count({
      where: { run_id: this.runRow.id, table_id: { in: group }, kind: 'target' },
    });
    return asked === 0;
  }

  /**
   * The other tables of the file a page without any may follow: the ones that
   * load and whose module nobody is being asked about.
   */
  private async siblingTables(source: SourceState, entry: ImportAiBatch): Promise<StagedPageTable['table'][]> {
    const own = new Set((entry.staged_from ?? []).map((s) => s.table_key));
    const tables = (
      (await this.d.prisma.import_tables.findMany({
        where: { run_id: this.runRow.id, source_id: source.row.id, is_manual: false },
        orderBy: { id: 'asc' },
        select: STAGED_TABLE_SELECT,
      })) as StagedPageTable['table'][]
    ).filter((t) => !isStagingTableReplaced(t) && !own.has(t.table_key));
    if (!tables.length) return [];
    const asked = (await this.d.prisma.import_decisions.findMany({
      where: { run_id: this.runRow.id, table_id: { in: tables.map((t) => t.id) }, kind: 'target', status: 'open' },
      select: { table_id: true },
    })) as { table_id: bigint | null }[];
    const open = new Set(asked.map((d) => String(d.table_id)));
    // Without a module of its own it settles nothing, but it still counts as another answer.
    return tables.map((t) => (open.has(String(t.id)) ? { ...t, target_key: null } : t));
  }

  /**
   * The new tables of the batch take the place of the old ones, and the batch
   * is recorded, all in one transaction: whoever finds the import later sees
   * the pages before or after, never both nor neither. When it cannot be
   * written the pages keep what they had.
   */
  private async commitBatch(
    source: SourceState,
    entry: ImportRereadBatch,
    swaps: PageSwap[],
    failed: ReadonlyMap<number, ImportAiBatchReason>,
    truncated: boolean,
  ): Promise<void> {
    const back = this.snapshot(source, entry);
    const pages = swaps.map((s) => s.page);
    const created = swaps.flatMap((s) => s.created);
    const toClassify = created.filter((id) => this.unclassified.has(id)).map(String);
    const close = (read: number[]) => {
      this.closeBatch(source, entry, read, failed, truncated);
      // In the same write: if the job is cut before classifying them, the next one knows.
      if (entry.status === 'saved' && toClassify.length) entry.to_classify = toClassify;
    };
    const replaced = swaps.flatMap((s) => s.old.map(({ table }) => table.id));
    const regrouped = await this.steady('documents', () =>
      this.d.staging.documentTables(this.runRow as unknown as StagingRunRecord, replaced),
    );
    let done: true | undefined;
    try {
      done = await this.steady('batch', async () => {
        back();
        // First what was read: without it the pages keep what they had.
        await this.keepRead(entry, swaps.flatMap((s) => s.read));
        close(pages);
        await this.d.prisma.$transaction(
          async (tx: Prisma.TransactionClient) => {
            // First the batch: it only passes while the run is this job's.
            await this.persist(source, tx);
            for (const swap of swaps) await this.swapPage(swap, tx);
          },
          { timeout: REREAD_COMMIT_TIMEOUT_MS },
        );
        return true as const;
      });
    } catch (error) {
      back();
      await this.discard(created);
      throw error;
    }
    if (!done) {
      back();
      // The answer of a commit can be lost: what is stored says how it ended.
      const landed = await this.steady('batch check', () => this.isClosed(source, entry));
      if (landed === undefined) {
        this.unclosed = true;
        return;
      }
      close(landed ? pages : []);
      if (!landed) {
        await this.discard(created);
        return;
      }
    }
    for (const swap of swaps) {
      swap.created.forEach((id) => this.touched.add(id));
      swap.kept.forEach((id) => this.touched.add(id));
      const { header, page } = swap;
      if (header) await this.steady(`page=${page} header`, () => this.attachHeader(source, page, header));
    }
    // Once per batch, after all its pages changed places. Not known (the base
    // failed): the document its new table says.
    const last = created[created.length - 1];
    if (last !== undefined && (!regrouped || regrouped.length)) this.regrouped.set(last, regrouped ?? []);
  }

  /**
   * What a page says of its document, read again: it leaves the table that had
   * it (maybe one that no longer loads) and goes to the one that has it now,
   * both at once, so it is neither lost nor in two of them (u5-59).
   */
  protected override async attachHeader(source: SourceState, page: number, pairs: HeaderPairs): Promise<boolean> {
    const mine = { run_id: this.runRow.id, store_id: this.runRow.store_id };
    return this.d.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const id = await this.headerTable(source, page, pairs, tx);
      if (id === null) return false;
      await dropHeaderOf(tx, mine, source.row.id, [page]);
      await this.setTableMeta(id, null, pairs, {}, tx);
      return true;
    });
  }

  /** The old rows of a page leave and what was decided about them follows its new table. */
  private async swapPage(swap: PageSwap, tx: ImportDb): Promise<void> {
    const { old, next, created, tables } = swap;
    const mine = { run_id: this.runRow.id, store_id: this.runRow.store_id };
    swap.kept = [];
    for (const [j, { table, rows, others }] of old.entries()) {
      if (others > 0) {
        // A table of several pages keeps the rows of the others, and only counts those.
        const leaving = { ...mine, table_id: table.id, id: { in: rows.map((r) => r.id) } };
        const numbers = (await tx.import_staging_rows.findMany({ where: leaving, select: { row_number: true } })) as { row_number: number }[];
        await tx.import_staging_rows.deleteMany({ where: leaving });
        if ((await tx.import_staging_rows.count({ where: { ...mine, table_id: table.id } })) > 0) {
          const ledger = await this.ledgerOf(table.id, tx);
          if (ledger) {
            await this.saveTable(table.id, { row_ledger: json(moveReadRows(ledger, numbers.map((r) => r.row_number))) }, tx);
          }
          swap.kept.push(table.id);
          continue;
        }
        // The others were of a page of this same batch: nothing is left in it.
      }
      const at = next[j];
      const successor = at === null ? null : created[at];
      // Same trace as a table replaced by a corrected file (§3.1 etapa 0).
      await this.saveTable(
        table.id,
        {
          status: 'skipped',
          row_count: 0,
          decided_by: json({
            ...(isRecord(table.decided_by) ? table.decided_by : {}),
            [STAGING_REPLACED_BY_KEY]: successor?.toString() ?? 'none',
          }),
        },
        tx,
      );
      await tx.import_staging_rows.deleteMany({ where: { ...mine, table_id: table.id } });
      await this.moveDecisions(table, successor, at === null ? [] : tables[at].headers, tx);
    }
  }

  /** What `closeBatch` changes in memory; the returned function puts it back. */
  private snapshot(source: SourceState, entry: ImportAiBatch): () => void {
    const progress = this.sourcePages.get(source.row.id);
    // The other batches keep their identity: the plan points to them.
    const batches = [...source.batches];
    const state = structuredClone({
      entry,
      pending: source.pending,
      failed: source.failed,
      done: source.done,
      hasSaved: source.hasSaved,
      read: this.pagesRead,
      progress: progress?.done ?? 0,
    });
    return () => {
      const { entry: kept, pending, failed, done, hasSaved, read, progress: at } = structuredClone(state);
      for (const key of Object.keys(entry)) if (!(key in kept)) delete (entry as unknown as Record<string, unknown>)[key];
      Object.assign(entry, kept);
      Object.assign(source, { batches: [...batches], pending, failed, done, hasSaved });
      this.pagesRead = read;
      if (progress) progress.done = at;
    };
  }

  /** Whether that batch is already closed in what is stored. */
  private async isClosed(source: SourceState, entry: ImportAiBatch): Promise<boolean> {
    const row = (await this.d.prisma.import_sources.findFirst({
      where: { id: source.row.id, run_id: this.runRow.id },
      select: { ai_batches: true },
    })) as { ai_batches: unknown } | null;
    return asBatches(row?.ai_batches).some((b) => b.dedup_id === entry.dedup_id && b.status !== 'in_flight');
  }

  /**
   * What was answered about a replaced table goes to the one that continues
   * it. An open card about a column follows its column by name; an answered
   * one is already in the inherited mapping. The rest no longer applies. Its
   * open «¿a qué módulo va?» replaces the one just asked: never two.
   */
  private async moveDecisions(
    old: StagedPageTable['table'],
    to: bigint | null,
    headers: string[],
    db: ImportDb,
  ): Promise<void> {
    const live = {
      run_id: this.runRow.id,
      store_id: this.runRow.store_id,
      table_id: old.id,
      status: { not: 'obsolete' },
    };
    if (to !== null) {
      const cards = (await db.import_decisions.findMany({
        where: live,
        select: { id: true, kind: true, status: true, suggested: true },
      })) as { id: bigint; kind: string; status: string; suggested: unknown }[];
      const columns = followedColumns(old);
      const asked = {
        run_id: this.runRow.id,
        store_id: this.runRow.store_id,
        table_id: to,
        kind: 'target',
        status: 'open',
      };
      for (const card of cards) {
        if (card.kind === 'target') {
          if (card.status === 'open') await db.import_decisions.updateMany({ where: asked, data: { status: 'obsolete' } });
          else if ((await db.import_decisions.count({ where: asked })) > 0) continue;
        }
        let suggested: Record<string, unknown> | null = null;
        if (COLUMN_DECISION_KINDS.includes(card.kind)) {
          const ref = decisionColumn(card.suggested);
          const name = columns.find((c) => typeof c.column_index === 'number' && columnRef(c.column_index) === ref)?.header;
          const at = name ? headers.findIndex((h) => normalizeHeader(h) === normalizeHeader(String(name))) : -1;
          if (card.status !== 'open' || at < 0) continue;
          const before = isRecord(card.suggested) ? card.suggested : {};
          suggested = {
            ...before,
            ...(typeof before.column === 'string' ? { column: columnRef(at) } : { column_index: at }),
          };
        }
        await db.import_decisions.updateMany({
          where: { ...live, id: card.id },
          data: { table_id: to, ...(suggested ? { suggested: json(suggested) } : {}) },
        });
      }
    }
    await db.import_decisions.updateMany({ where: live, data: { status: 'obsolete' } });
  }

  /** The new data of the document, with what the person assigned by hand in the old one. */
  private mergedHeader(fresh: HeaderPairs | null, old: unknown): unknown {
    const assigned = isRecord(old) && isRecord(old.assigned) ? old.assigned : {};
    if (!fresh || !Object.keys(assigned).length) return fresh ?? old;
    const kept = Object.entries(assigned).filter(
      ([, choice]) =>
        isRecord(choice) && (typeof choice.header_key !== 'string' || fresh.some((h) => h.key === choice.header_key)),
    );
    return { detected: fresh, assigned: Object.fromEntries(kept) };
  }

  /** What the new table takes from the one it replaces: module, movement and mapping by header. */
  private inherited(old: StagedPageTable['table'] | undefined, headers: string[], rows: readonly Pick<ReadRow, 'cells'>[]): Record<string, unknown> {
    const before = old ? followedColumns(old).filter((c) => c.field && c.header) : [];
    const used = new Set<string>();
    const columns = headers.map((header, i): StagingColumn => {
      const same = before.find(
        (c) => !used.has(c.field as string) && normalizeHeader(String(c.header)) === normalizeHeader(header),
      );
      if (same) used.add(same.field as string);
      return {
        ref: columnRef(i),
        column_index: i,
        header,
        field: same?.field ?? null,
        decided_by: same?.decided_by ?? 'llm',
        ...(same?.movement ? { movement: same.movement } : {}),
        ...(same?.relation ? { relation: same.relation } : {}),
      };
    });
    const fields = this.fieldsOf(old?.target_key ?? null);
    const column_map = json((fields.length ? autoMapColumns(columns, fields, new Map(columns.map((c, i) => [c.ref, rows.map((row) => row.cells[i] ?? '')]))) : columns).map(columnEntry));
    if (!old) return { column_map };
    const parses = inheritedParses(old, headers);
    return {
      column_map,
      ...(parses.length ? { layout_ops: json(parses) } : {}),
      target_key: old.target_key,
      movement: old.movement,
      source_system: old.source_system,
      atomicity: old.atomicity,
      is_payroll: old.is_payroll,
      deferred_kind: old.deferred_kind,
      unsupported_kind: old.unsupported_kind,
      // A table left out stays out: a reread does not load it by itself.
      status: STAGING_IGNORED_TABLE_STATUSES.includes(old.status) ? old.status : 'pending',
      ...(isRecord(old.decided_by) ? { decided_by: json(old.decided_by) } : {}),
    };
  }

  private fieldsOf(target: string | null): readonly FieldSpec[] {
    if (!target || !this.d.catalog) return [];
    try {
      return this.d.catalog.get(target as Parameters<CascadeTargetCatalog['get']>[0])?.fields ?? [];
    } catch {
      return [];
    }
  }

  /** New tables that never took their place: they were never in the preview. */
  private async discard(ids: bigint[]): Promise<void> {
    ids.forEach((id) => this.unclassified.delete(id));
    if (!ids.length) return;
    const written = { run_id: this.runRow.id, table_id: { in: ids } };
    try {
      await this.d.prisma.import_staging_rows.deleteMany({ where: written });
      await this.d.prisma.import_decisions.deleteMany({ where: written });
      await this.d.prisma.import_tables.deleteMany({ where: { run_id: this.runRow.id, id: { in: ids } } });
    } catch (error) {
      this.unclosed = true;
      this.d.logger.error(
        `[ImportReread] run=${this.runRow.public_id} new tables not discarded: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  private async hasTables(sourceId: number): Promise<boolean> {
    return (await this.d.prisma.import_tables.count({ where: { run_id: this.runRow.id, source_id: sourceId } })) > 0;
  }

  /** Type cut (§7.2 E3 rule 1): the first reading of a source that failed whole. */
  private async cutSource(
    source: SourceState,
    entry: ImportAiBatch,
    first: RereadAnswer,
    cut: { status: 'deferred' | 'unsupported'; kind: string },
  ): Promise<void> {
    const item = { ...first.item, pages: [...entry.pages] };
    entry.staged_from = this.cutTables(item, first.data).map(({ table_key }) => ({ table_key, after: 0 }));
    await this.persist(source);
    const rest = source.batches.filter((b) => b !== entry && this.isMine(b) && b.status === 'in_flight');
    for (const b of rest) {
      b.status = 'excluded';
      b.reason = cut.status === 'deferred' ? 'deferred' : 'skipped';
    }
    const gone = new Set(rest.flatMap((b) => b.pages));
    source.failed = source.failed.filter((f) => !gone.has(f.page));
    try {
      await this.saveCut(item, entry, first.data, first.masker, cut);
    } catch (error) {
      if (!(error instanceof StopReading)) this.unclosed = true;
      throw error;
    }
  }

  // ─── Closing ──────────────────────────────────────────────────────────────

  /** Read pages leave `pages_failed_ai` / `pages_pending`; the rest keep their state. */
  protected override markPagesDone(item: WorkItem): void {
    this.markRead(item.source, item.pages);
  }

  private markRead(source: SourceState, pages: readonly number[]): void {
    const set = new Set(pages);
    const unread = new Set([...source.pending, ...source.failed.map((f) => f.page)]);
    source.done += [...set].filter((p) => unread.has(p)).length;
    source.pending = source.pending.filter((p) => !set.has(p));
    source.failed = source.failed.filter((f) => !set.has(f.page));
    source.hasSaved = true;
    this.pagesRead += set.size;
    const progress = this.sourcePages.get(source.row.id);
    if (progress) progress.done = Math.min(progress.total, progress.done + set.size);
  }

  /** Leaves the batch `saved` with the pages it read and a `failed` one with the others. */
  private closeBatch(
    source: SourceState,
    entry: ImportAiBatch,
    read: number[],
    failed: ReadonlyMap<number, ImportAiBatchReason>,
    truncated: boolean,
  ): void {
    if (entry.status !== 'in_flight') return;
    delete entry.staged_from;
    delete (entry as ImportRereadBatch).asked;
    const lost = entry.pages.filter((p) => !read.includes(p));
    const reason = failed.get(lost[0]) ?? 'skipped';
    for (const f of source.failed) {
      const code = failed.get(f.page);
      if (code && code !== 'skipped') f.code = code;
    }
    if (!read.length) {
      entry.status = 'failed';
      entry.reason = reason;
      return;
    }
    if (lost.length) {
      source.batches.splice(source.batches.indexOf(entry) + 1, 0, {
        ...entry,
        pages: lost,
        estimate: 0,
        tokens_in: 0,
        tokens_out: 0,
        calls: 0,
        status: 'failed',
        reason,
      });
    }
    entry.pages = read;
    entry.status = 'saved';
    if (truncated) entry.truncated = true;
    this.markRead(source, read);
  }

  /**
   * Leaves the run ready for review, whatever happened before: every batch is
   * closed (one never asked ends `failed`, without charge, so the view says
   * that page was not read again) and no table stays `rereading`. What cannot
   * be written, and a table that could be neither validated nor asked about,
   * go to the rescue (`unclosed`).
   */
  private async settle(): Promise<void> {
    // A call whose spend could not be recorded, while its batch still says so.
    const lost = this.registered().filter((b: ImportRereadBatch) => b.status === 'in_flight' && b.asked);
    if (lost.length) {
      const counted = await this.steady('usage', async () => {
        await this.updateUsage((usage) => usageWithAsked(usage, lost) as UsageJson);
        return true;
      });
      if (!counted) {
        this.unclosed = true;
        return;
      }
    }
    await this.prepareTouched();
    // Not validated twice: its card is asked again (answering it validates
    // the table). Without even that nobody would explain it: the rescue, now
    // or at the next sweep, leaves it in review.
    const closed: bigint[] = [];
    for (const id of this.touched) {
      const asked = await this.steady(`table=${id} card`, async () => {
        await this.d.staging.askTarget(this.runRow as unknown as StagingRunRecord, id, this.targetOptions(), true);
        return true;
      });
      if (!asked) closed.push(id);
    }
    if (closed.length) this.unclosed = true;
    for (const source of this.sources) {
      for (const b of source.batches) {
        if (!this.isMine(b) || b.status !== 'in_flight') continue;
        b.status = 'failed';
        b.reason = 'skipped';
        delete b.staged_from;
        delete (b as ImportRereadBatch).asked;
      }
      // Classified by now, or asked when the read closes.
      for (const b of source.batches) if (this.isMine(b)) delete (b as ImportRereadBatch).to_classify;
      const kept = await this.steady(`source=${source.row.id} batches`, async () => {
        await this.persist(source);
        return true;
      });
      if (!kept) this.unclosed = true;
    }
    const analyzing = { run: { is: { status: 'analyzing', revision: this.runRow.revision } } };
    // The status each table had when the reread was accepted; a new one is `pending`.
    const before = Object.entries(rereadMarkOf(this.runRow)?.tables ?? {}).filter(([, status]) => status !== 'pending');
    const ready = await this.steady('tables', async () => {
      const waiting = { run_id: this.runRow.id, status: 'rereading', ...analyzing };
      for (const [id, status] of before) {
        if (closed.some((c) => c.toString() === id)) continue;
        await this.d.prisma.import_tables.updateMany({ where: { ...waiting, id: BigInt(id) }, data: { status } });
      }
      return this.d.prisma.import_tables.updateMany({
        where: { ...waiting, ...(closed.length ? { id: { notIn: closed } } : {}) },
        data: { status: 'pending' },
      });
    });
    if (!ready) this.unclosed = true;
  }

  /** A source that cannot be read again keeps its rows: only the platform is told. */
  protected override async failSource(
    source: SourceState,
    code: SourceFailureCode,
    _message: string,
    alert: boolean | string,
  ): Promise<void> {
    source.failedSource = true;
    this.d.logger.warn(
      JSON.stringify({ event: 'import_reread_source_failed', code, store_id: this.runRow.store_id, public_id: this.runRow.public_id }),
    );
    if (alert === false) return;
    this.alertOnce(
      IMPORT_AI_CONFIG_ERROR_ALERT,
      alert === true ? 'Error de configuración de la IA del importador' : 'Error inesperado en la lectura con IA del importador',
      alert === true ? {} : { severity: 'warning', error_name: alert as string, cause: 'unexpected' },
    );
  }
}

/** `3-4`, `1` (labels only, never values). */
function pageRangeLabel(item: WorkItem): string {
  const pages = item.pages;
  const base = pages.length > 1 ? `${pages[0]}-${pages[pages.length - 1]}` : String(pages[0]);
  return item.strips && item.strips.length
    ? `${base}:t${item.strips[0] + 1}-${item.strips[item.strips.length - 1] + 1}`
    : base;
}

/**
 * Truncated (§7.2): 2 pages → two of 1; a photo's strips → two groups
 * (10 → 5 + 5…); a free-text chunk → two halves. `null` for a single page,
 * strip or line: its rows are kept as doubtful.
 */
function splitTruncated(item: WorkItem): WorkItem[] | null {
  if (item.mode === 'free_text') {
    const halves = item.text ? halveText(item.text) : null;
    if (!halves || !halves[0].trim() || !halves[1].trim()) return null;
    return halves.map((text, i) => ({
      ...item,
      text,
      batch: item.batch * 1000 + i + 1,
      partial: i === 0 ? true : item.partial,
      estimate: Math.ceil(item.estimate / 2),
    }));
  }
  if (item.strips && item.strips.length > 1) {
    const middle = Math.ceil(item.strips.length / 2);
    return [item.strips.slice(0, middle), item.strips.slice(middle)].map((strips, i) => ({
      ...item,
      strips,
      mode: 'strip' as const,
      batch: item.batch * 100 + i + 1,
      partial: i === 0 ? true : item.partial,
      estimate: Math.ceil((item.estimate * strips.length) / item.strips!.length),
    }));
  }
  if (item.pages.length > 1) {
    return item.pages.map((page) => ({
      ...item,
      pages: [page],
      batch: page,
      estimate: Math.ceil(item.estimate / item.pages.length),
    }));
  }
  return null;
}

export { writePageObjects };
