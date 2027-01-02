/**
 * Types of the classification cascade R → C → K → L → U (plan §3.3, u2-02).
 *
 * The cascade reads the normalized tables of one run (stage 3) and decides,
 * for every table, its target module, its movement, the field of each column
 * and the deterministic format operations, with who decided each thing. What
 * no level decides becomes an open decision card («Elige tú»): the cascade
 * never fails a run for lack of AI (D20).
 */
import type {
  Decider,
  ImportColumnDecision,
  ImportDecisionImpact,
  ImportDecisionKind,
  ImportDecisionOption,
  ImportDecisionSuggestedBy,
  ImportDeferredKind,
  ImportDeferredKindEntry,
  ImportFormatClass,
  ImportFormatOp,
  ImportTargetKey,
  ImportUnsupportedKind,
  MovementKind,
} from '../../contracts/imports-contract';
import type { ClassifierPayload } from '../../contracts/import-target-handler.types';
import type { NormalizedSourceTotals, NormalizedTable } from '../../normalize/normalize.types';
import type { ImportRowLedger } from '../../normalize/row-ledger';

/** One table of the run, as the analysis lane hands it to the cascade. */
export interface CascadeTableInput {
  /** Opaque id of the table inside the run (never a file name or a value). */
  table_id: string;
  source_id: number;
  /** Opaque key of the extractor (`s<n>`, `p<n>`, `s1.t2`…). */
  table_key: string;
  /** «Hoja1», «pág. 3». Only stored in `import_tables.locator`. */
  locator: string;
  format: ImportFormatClass;
  /**
   * Normalized table (stage 3). `null` for pages without legible text,
   * photos and free text without delimiters: mandatory L work (§3.3).
   * A hidden sheet only brings rows (the first ones) when it has no header.
   */
  table: (Pick<NormalizedTable, 'columns' | 'rows'> & Partial<Pick<NormalizedTable, 'header_source'>>) | null;
  /** Sheet name, used by source profiles only (never sent to K). */
  sheet_name?: string;
  /** Its file, and the one inside a ZIP: they only make a list of persons doubtful, never decide (never stored nor sent to K). */
  file_names?: readonly string[];
  /** What is written above its header («CLIENTES»), top down: a hint, like the name of the sheet (never sent to K). */
  titles?: readonly string[];
  /** Nobody read what is written above it (a page read with AI): a list of persons may be of anybody. */
  titles_unread?: true;
  /**
   * First characters of the source as text (OFX, MT940, UBL XML…): read by
   * the format signatures of R only. Never stored nor sent to K.
   */
  head_text?: string;
  /**
   * Table of the file this one corrects (`import_tables.id`): what the
   * person decided there (module, movement, columns, «No importar») is their
   * answer here too.
   */
  corrects?: bigint;
  /**
   * `corrects` is not a file taken out but the same entries before they were
   * shared out by periods (u6-12), maybe in the import of the first part:
   * only how its columns are read comes along, never an accounting answer.
   */
  corrects_period?: { run_id: number };
  /**
   * `table.rows` are not all of its rows. `ended`: the others were read and
   * all are plans or bookings that are over; `current`: some is not, or
   * nobody read them.
   */
  beyond_sample?: 'ended' | 'current';
  /** One of those rows is of a company, a supplier or an employee, or nobody read them: the list may not be of customers only. */
  others_beyond_sample?: true;
  /** Rows it brought and which ones are not records (§18.1), stored as it comes. */
  row_ledger?: ImportRowLedger;
  /** Figures of its «Total» row, stored as they come (u6-13). */
  source_totals?: NormalizedSourceTotals;
  /**
   * Registered without classifying it (u6-21a): no level, card nor staging.
   * `hidden_sheet` · a hidden sheet with data; `totals` · every row it brought
   * was discarded.
   */
  set_aside?: 'hidden_sheet' | 'totals';
}

/** One run handed to the cascade. */
export interface CascadeRunInput {
  run_id: number;
  run_public_id: string;
  /** `import_runs.revision` when the analysis started (pool dedup id). */
  revision: number;
  /** Attempt of the analysis job (BullMQ `attemptsMade + 1`). */
  attempt: number;
  store_id: number;
  organization_id: number;
  /** Author of the run (audit trail of the K calls). */
  user_id?: number;
  /**
   * Module the run was opened from (`?context=`). Only a hint: it breaks
   * ties in R and travels to K as data, it never filters targets (D11).
   */
  context_hint?: ImportTargetKey | null;
  /** Today in the store (`YYYY-MM-DD`); by default, today in Colombia. */
  today?: string;
  /** «Seguir sin IA» (D20): no K call at all, the rest goes to U. */
  ai_disabled?: boolean;
  /**
   * Targets the PERSON already chose in Revisar, by `cascadeTableRef`
   * (`<target_key>` / `deferred:<kind>` / `unsupported:<kind>`). A
   * re-analysis classifies those tables for that target (movement card,
   * columns, format), never for the one the levels would pick. `run()`
   * reads them from the run's live decisions when the caller omits them.
   */
  person_targets?: Readonly<Record<string, string>>;
  /**
   * K calls this run already made in earlier analyses (re-analysis, job
   * retry, another lane): they count against the per-run ceiling
   * `IMPORT_CASCADE_MAX_K_CALLS`. `run()` reads it from
   * `import_runs.ai_usage.classifier_calls` when the caller omits it and adds
   * this invocation's calls back afterwards.
   */
  k_calls_used?: number;
  /**
   * EVERY table of each source being analysed: persisting marks `skipped`
   * the tables of these sources that are not in the list (re-analysis). A
   * lane that classifies only some tables of a source (the pages the AI just
   * read) says so with `only_these`.
   */
  tables: readonly CascadeTableInput[];
  /** `tables` are some of the tables of their sources: the others stay as they are. */
  only_these?: boolean;
  /**
   * How the previous call of the SAME pass ended (`k_bad_answers`,
   * `k_stopped`): a lane that sends its tables one by one stops K as if they
   * had come together.
   */
  k_previous?: Pick<CascadeRunResult, 'k_bad_answers' | 'k_stopped'>;
}

/**
 * Why a table (or part of it) fell to U («Elige tú»). Never a plan limit
 * (D3): only the store pool, the platform provider, the per-run ceiling or
 * the user's choice.
 */
export type CascadeUserReason =
  /** «Seguir sin IA». */
  | 'ai_disabled'
  /** The store pool is paused (cap 0 or exhausted): `AiPoolService.check`. */
  | 'pool_paused'
  /** The platform classifier failed or refused (provider side, D3). */
  | 'platform_unavailable'
  /** The run already used its `IMPORT_CASCADE_MAX_K_CALLS` K calls. */
  | 'call_cap'
  /** The table had more questions than one K call takes; these were left out. */
  | 'question_cap'
  /**
   * K was asked but its answer was unusable (invalid or refused by the
   * model). After two in a row K stops for the rest of the run with this
   * reason: the calls were charged (D1) and the platform did not fail.
   */
  | 'unusable_answer'
  /** K answered `uncertain` or below the «no reconocido» threshold. */
  | 'low_confidence'
  /** K was not asked about it (no candidate, nothing to ask). */
  | 'not_asked';

/**
 * Table outcome. `classified`: has (or will have, once its open decisions
 * are answered) a target and goes to staging. `pending_ai`: mandatory L
 * work. `deferred` / `unsupported`: no staging, no L, outside `can_confirm`.
 * `skipped`: the table has no record (`ignored_reason`).
 */
export type CascadeTableStatus = 'classified' | 'pending_ai' | 'deferred' | 'unsupported' | 'skipped';

/** One decision card the cascade opens (or creates already resolved). */
export interface CascadeDecisionDraft {
  kind: Extract<
    ImportDecisionKind,
    'target' | 'movement' | 'column' | 'column_movement' | 'format' | 'relation'
  >;
  /**
   * Header of the column, in memory only (the analysis view, the specs).
   * Never persisted: `import_decisions` lives as long as the store and keeps
   * only ids, field keys and codes (§4.2 rule 3, D15) → `column_index`.
   */
  column?: string | null;
  /** Position of the column in the normalized table (`null` + `split_of` for a split's new column). */
  column_index?: number | null;
  split_of?: number;
  impact: ImportDecisionImpact;
  status: 'open' | 'resolved';
  options: ImportDecisionOption[];
  suggested: string | null;
  suggested_by: ImportDecisionSuggestedBy | null;
  chosen: string | null;
  /** `user`: the person's own choice carried into a re-analysis (forced target). */
  chosen_by: 'suggested' | 'user' | null;
  /** Confidence reported by K (`null` for chat adapters and U). */
  confidence?: number | null;
  /** Kind data without values (e.g. `reason`, `format_kind`). */
  details?: Record<string, unknown>;
}

/**
 * A format op of the cascade: the contract op (`column` = header, in memory)
 * plus the column position. `import_tables.layout_ops` stores it by index
 * only (§4.2 rule 3, §7.6), never by header.
 */
export type CascadeFormatOp = ImportFormatOp & { column_index: number };

/** Key of a table of the run in `CascadeRunInput.person_targets`. */
export function cascadeTableRef(sourceId: number, tableKey: string): string {
  return `${sourceId}|${tableKey}`;
}

/** A non-blocking notice shown in Revisar (copy keys of §14.9, u5-03). */
export interface CascadeNotice {
  key: string;
  params?: Record<string, string>;
}

/** Who decided the target / movement, and why U when it is U. */
export interface CascadeDecidedBy {
  decided_by: Decider | null;
  confidence: number | null;
  reason?: CascadeUserReason;
}

/** The cache entry that decided (part of) a table: «Recordado de tu importación del 4 dic». */
export interface CascadeCacheHit {
  entry_id: number;
  /** When the remembered mapping was last used (before this hit). */
  remembered_at: string;
}

/**
 * One column of `column_map` (§4: `{column_index, header, field, confidence,
 * decided_by}`). `column_index: null` for the second column of an accepted
 * `split` (`split_of` = the column it comes from).
 */
export interface CascadeColumnDecision extends ImportColumnDecision {
  column_index: number | null;
  split_of?: number;
  /** The one column kept of a table set aside: its header says it is history (§18.3). */
  history?: true;
}

/** Classification of one table. */
export interface CascadeTableResult {
  table_id: string;
  source_id: number;
  table_key: string;
  locator: string;
  format: ImportFormatClass;
  status: CascadeTableStatus;
  target: CascadeDecidedBy & { key: ImportTargetKey | null };
  movement: CascadeDecidedBy & {
    kind: MovementKind | null;
    alternatives: MovementKind[];
  };
  /** Known source system («vendix_template», «siigo»…), if R detected it. */
  source_system?: string;
  /** One entry per column, in column order (`field: null` = ignored / open). */
  column_map: CascadeColumnDecision[];
  /**
   * Resolved `format` answers, applied deterministically by u2-04, plus the
   * order a still doubtful date column was read with.
   */
  format_ops: CascadeFormatOp[];
  /** Columns flagged «Formato dudoso» that no level resolved. */
  doubtful_columns: string[];
  deferred_kind?: ImportDeferredKind;
  /** Label and route of today's «Carga con plantilla» of a deferred table. */
  deferred?: ImportDeferredKindEntry;
  unsupported_kind?: ImportUnsupportedKind;
  row_ledger?: ImportRowLedger;
  source_totals?: NormalizedSourceTotals;
  /** Set aside with headers of employees or payroll: downloading the original asks for that permission (§18.2). */
  is_payroll?: boolean;
  /** Why a `skipped` table does not load. */
  ignored_reason?: 'totals';
  /** §18.3: whether the classified table is history; Revisar and `confirm` read it instead of the rows. */
  stock_history?: boolean;
  decisions: CascadeDecisionDraft[];
  notices: CascadeNotice[];
  /** Columns with data the `supplier_column_not_loaded` notice is about. */
  supplier_columns?: number[];
  cache_hit?: CascadeCacheHit;
  /** The masked payload sent to K for this table, if any (D8, §3.4 rule 12). */
  classifier_payload: ClassifierPayload | null;
  classifier_payload_sha256: string | null;
  /** Fields of the target that must be present (cache miss rule). */
  required_groups?: string[][];
}

/** Usage of the K level in one run (charged to the store pool, D1). */
export interface CascadeKUsage {
  /** Calls actually sent to the provider. */
  calls: number;
  /** Tokens charged to the store pool. */
  tokens: number;
  /** At least one call was charged with the estimate (no usage reported). */
  estimated: boolean;
}

export interface CascadeRunResult {
  tables: CascadeTableResult[];
  k: CascadeKUsage;
  /** First reason that stopped K for the rest of the run, if any. */
  k_stopped?: CascadeUserReason;
  /** Unusable answers in a row at the end, when there are any. */
  k_bad_answers?: number;
}

/** Ceiling of K calls per run (§3.3: «techo de 20 llamadas K por run»). */
export const IMPORT_CASCADE_MAX_K_CALLS = 20;
