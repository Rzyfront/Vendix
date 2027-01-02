import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { mapColumnsBySynonyms } from '@common/ai-ingest/sheets/column-mapper';
import { ClassifierClientService } from '../../../../../ai-engine/classifier/classifier-client.service';
import {
  IMPORT_DEFERRED_KINDS,
  type Decider,
  type ImportDecisionOption,
  type ImportDeferredKind,
  type ImportDeferredKindEntry,
  type ImportTargetKey,
  type MovementKind,
  isImportUnsupportedKind,
} from '../../contracts/imports-contract';
import { importMovementEnabled } from '../../contracts/import-decisions';
import { IMPORT_CLASSIFIER_PROFILE } from '../../ai/import-ai.constants';
import { ImportClassifierQuotaService } from '../../ai/import-classifier-quota.service';
import type { NormalizedColumn, NormalizedRow } from '../../normalize/normalize.types';
import { isUnitColumn } from '../../normalize/unit-columns';
import { takesColumn } from '../../staging/staging-layout';
import { MappingCacheService, type MappingCacheHit } from '../mapping-cache.service';
import { buildClassifierPayload, classifierPayloadSha256, serializeClassifierPayload } from '../payload-builder';
import type {
  CascadeColumnDecision,
  CascadeDecisionDraft,
  CascadeFormatOp,
  CascadeNotice,
  CascadeRunInput,
  CascadeRunResult,
  CascadeTableInput,
  CascadeTableResult,
  CascadeUserReason,
} from './cascade.types';
import { IMPORT_CASCADE_MAX_K_CALLS, cascadeTableRef } from './cascade.types';
import {
  DEFERRED_CHOICE_PREFIX,
  UNSUPPORTED_CHOICE_PREFIX,
  buildKQuestions,
  buildKRequest,
  kCallOutcome,
  readKAnswer,
  type KAnswer,
} from './classifier-level';
import { decisionStatus } from './decision-rule';
import { formatDoubts, formatOpForChoice, formatOptionLabels, type FormatDoubt } from './format-ops';
import {
  RULE_MIN_COVERAGE,
  RULE_SYNONYM_CONFIDENCE,
  VENDIX_TEMPLATE_SYSTEM,
  columnCells,
  defaultMovement,
  forcedTargetRule,
  isProductTarget,
  ruleLevel,
  type RuleCandidate,
  type RuleLevelOptions,
  type RuleOutcome,
  stockHistoryKind,
} from './rule-level';
import { neverTakes } from '@common/ai-ingest/sheets/column-title-rules';
import { isClosedTarget, isCountUsed, isOtherCount, priceTitleDoubt, type PriceTitleDoubt } from './price-titles';
import { saleLineTables } from './sale-lines';
import {
  SETTLED_PAYROLL,
  hasPayrollHeaders,
  hiddenSheetMayBePayroll,
  namesPayroll,
  isChosenHistoryTarget,
  isPastStock,
  isSupplierDataHeader,
  mayHoldStaffAdvances,
  tableNameOf,
} from './signatures';
import { maskClassifierText } from '../masker';
import { ImportCascadePersistenceService } from './cascade-persistence.service';
import { ImportSourceProfileRegistry } from './source-profiles';
import { CascadeTargetCatalog, IMPORT_DEFERRED_TAKEN_BY, IMPORT_FORMAT_TARGETS, type CascadeTargetSpec } from './target-catalog';
import {
  IMPORT_CASCADE_NOTICES,
  IMPORT_DEFERRED_LABELS,
  IMPORT_IGNORE_COLUMN,
  IMPORT_IGNORE_COLUMN_LABEL,
  IMPORT_MOVEMENT_LABELS,
  IMPORT_STOCK_FIELDS as STOCK_FIELDS,
  IMPORT_TARGET_LABELS,
  IMPORT_UNSUPPORTED_LABELS,
} from './target-labels';

/**
 * Deferred kinds the cascade recognises (SP4). Defaults to
 * `IMPORT_DEFERRED_KINDS` of u0-03; specs inject their own list (e.g. with
 * `bank_statement` after u3-14 removed it).
 */
export const IMPORT_CASCADE_DEFERRED_KINDS = Symbol('IMPORT_CASCADE_DEFERRED_KINDS');
export type CascadeDeferredKinds = Readonly<Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>>;

const STOCK_MOVEMENTS: MovementKind[] = ['initial_stock', 'stock_count', 'stock_adjustment'];
/** Column questions offer the fields of at most this many candidate targets. */
const K_CANDIDATE_TARGETS = 3;
/** Targets whose fields K is offered when R has no candidate (after the hint). */
const K_DEFAULT_FIELD_TARGETS: readonly ImportTargetKey[] = ['products', 'customers', 'suppliers'];
/** Unusable K answers in a row (invalid / refused) before K stops for the run. */
const K_MAX_BAD_ANSWERS = 2;

/** A table as it was confirmed in Revisar, for the store cache (level C). */
export interface CascadeConfirmedTable {
  /** Headers of the source table, in column order (hashed, never stored). */
  headers: readonly string[];
  format: CascadeTableResult['format'];
  target_key: ImportTargetKey;
  movement: MovementKind | null;
  /** Final `column_map`, the person's choices included. */
  column_map: readonly { column_index: number | null; field: string | null }[];
}

interface ColumnState {
  field: string | null;
  decided_by: Decider;
  confidence: number | null;
  /** Pre-decided outside the target (supplier columns of products, empty columns). */
  fixed?: boolean;
  /** R's synonym is not enough: its title may be of a total, or with the tax ({@link priceTitleDoubt}). */
  ask?: PriceTitleDoubt;
}

/** Working state of one classified table while it walks the levels. */
interface WorkTable {
  input: CascadeTableInput;
  columns: readonly NormalizedColumn[];
  rows: readonly NormalizedRow[];
  dataColumns: number[];
  rule: Extract<RuleOutcome, { kind: 'target' }>;
  target: ImportTargetKey | null;
  targetBy: Decider | null;
  targetConfidence: number | null;
  /** K's target suggestion and its card. */
  kTarget?: KAnswer;
  movement: MovementKind | null;
  movementBy: Decider | null;
  movementConfidence: number | null;
  kMovement?: KAnswer;
  state: Map<number, ColumnState>;
  kColumns: Map<number, KAnswer>;
  doubts: FormatDoubt[];
  kFormats: Map<number, KAnswer>;
  formatOps: CascadeFormatOp[];
  cacheHit?: MappingCacheHit;
  /** Why the parts K did not decide fell to U. */
  userReason?: CascadeUserReason;
  /** Outcome forced by K: `deferred:<kind>` / `unsupported:<kind>`. */
  forced?: CascadeTableResult['status'];
  forcedKind?: string;
  payload: ReturnType<typeof buildClassifierPayload> | null;
  /** Indexes of the columns that name a supplier (§18.4.1). */
  supplierColumns: number[];
}

function hasData(index: number, rows: readonly NormalizedRow[]): boolean {
  return rows.some((row) => (row.cells[index]?.raw ?? '').trim() !== '');
}

function emptyResult(input: CascadeTableInput): CascadeTableResult {
  return {
    table_id: input.table_id,
    source_id: input.source_id,
    table_key: input.table_key,
    locator: input.locator,
    format: input.format,
    status: 'classified',
    target: { key: null, decided_by: null, confidence: null },
    movement: { kind: null, decided_by: null, confidence: null, alternatives: [] },
    column_map: [],
    format_ops: [],
    doubtful_columns: [],
    decisions: [],
    notices: [],
    classifier_payload: null,
    classifier_payload_sha256: null,
    ...(input.row_ledger ? { row_ledger: input.row_ledger } : {}),
    ...(input.source_totals ? { source_totals: input.source_totals } : {}),
  };
}

/**
 * The classification cascade R → C → K → L → U (plan §3.3, u2-02).
 *
 * - R and C decide what they can at no cost and send nothing out.
 * - K asks every open question of a table in ONE call over the masked
 *   payload (D8), at most `IMPORT_CASCADE_MAX_K_CALLS` (20) calls per run.
 *   Before each call the store pool is checked (paused = cap 0 or
 *   exhausted → U, without an error, D20); after each answered call it is
 *   charged with the API of u1-02 (D1). A platform failure sends the rest
 *   of the run to U as `platform_unavailable` without touching the balance.
 * - L (reader) is never called here: tables without legible text come back
 *   `pending_ai` for the consent flow of u4-02 / u4-04.
 * - U: whatever is left is an open card («Elige tú»); stock and accounting
 *   always ask (§3.3, D13).
 * - `deferred` / `unsupported` tables get no staging, no L and no more AI.
 */
@Injectable()
export class ImportCascadeService {
  private readonly logger = new Logger(ImportCascadeService.name);
  private readonly deferredKinds: CascadeDeferredKinds;

  constructor(
    private readonly catalog: CascadeTargetCatalog,
    private readonly classifier: ClassifierClientService,
    private readonly quota: ImportClassifierQuotaService,
    @Optional() private readonly cache?: MappingCacheService,
    @Optional() private readonly profiles?: ImportSourceProfileRegistry,
    @Optional() @Inject(IMPORT_CASCADE_DEFERRED_KINDS) deferredKinds?: CascadeDeferredKinds,
    @Optional() private readonly persistence?: ImportCascadePersistenceService,
  ) {
    this.deferredKinds = deferredKinds ?? IMPORT_DEFERRED_KINDS;
  }

  /**
   * Classifies the run and writes `import_tables` / `import_decisions`
   * (idempotent per source). Called by the analysis lane (u2-03) inside the
   * job's tenant context. It does NOT teach the store cache: suggestions are
   * not confirmed yet (see `rememberConfirmed`).
   */
  async run(input: CascadeRunInput): Promise<CascadeRunResult & { table_ids: Map<string, bigint> }> {
    const ref = {
      run_id: input.run_id,
      run_public_id: input.run_public_id,
      store_id: input.store_id,
      organization_id: input.organization_id,
      user_id: input.user_id,
    };
    // A corrected file starts from what the person decided in the old one.
    if (this.persistence) await this.persistence.inheritCorrected(ref, input.tables);
    // A re-analysis classifies the tables whose target the person already
    // chose for THAT target (movement, columns, format), never another one.
    let effective = input;
    if (!input.person_targets && this.persistence) {
      const person_targets = await this.persistence.personTargets(ref, input.tables);
      if (Object.keys(person_targets).length) effective = { ...input, person_targets };
    }
    // «Techo de 20 llamadas K por run»: the count lives in the run
    // (`import_runs.ai_usage.classifier_calls`), not in this invocation.
    if (effective.k_calls_used === undefined && this.persistence) {
      effective = { ...effective, k_calls_used: await this.persistence.kCallsUsed(ref) };
    }
    const result = await this.classify(effective);
    if (this.persistence && result.k.calls > 0) await this.persistence.addKCalls(ref, result.k.calls);
    const table_ids = this.persistence ? await this.persistence.persist(ref, result, { only_these: input.only_these }) : new Map<string, bigint>();
    return { ...result, table_ids };
  }

  /**
   * Level C learns (§3.3 «decisión confirmada en esta tienda», §3.1 stage
   * 10): header keys → fields of every table of a run the person CONFIRMED,
   * with the final target, movement and columns, their own choices
   * included. Cancelled, expired or unconfirmed runs teach nothing. Called
   * by the post-process of the applied run (u2-05). Never throws.
   */
  async rememberConfirmed(input: {
    store_id: number;
    organization_id: number;
    tables: readonly CascadeConfirmedTable[];
  }): Promise<void> {
    if (!this.cache) return;
    for (const table of input.tables) {
      const columns = new Map<number, string>();
      for (const entry of table.column_map) {
        if (entry.column_index === null || !entry.field || entry.field === IMPORT_IGNORE_COLUMN) continue;
        columns.set(entry.column_index, entry.field);
      }
      await this.cache.remember({
        store_id: input.store_id,
        organization_id: input.organization_id,
        headers: table.headers,
        // The files inside a ZIP are looked up as the sheets they are.
        format: table.format === 'zip' ? 'sheet' : table.format,
        target_key: table.target_key,
        movement: table.movement,
        columns,
      });
    }
  }

  /** Classifies every table of the run. Never throws for lack of AI. */
  async classify(input: CascadeRunInput): Promise<CascadeRunResult> {
    const specs = this.enabledSpecs();
    const results: CascadeTableResult[] = [];
    const work: WorkTable[] = [];
    const k = { calls: 0, tokens: 0, estimated: false };
    // The ceiling is per RUN (§3.3): calls of earlier analyses of this run
    // (re-analysis, job retry, another lane) count against it.
    const priorCalls = Math.max(0, Math.floor(input.k_calls_used ?? 0));
    let badAnswers = input.k_previous?.k_bad_answers ?? 0;
    let kStopped: CascadeUserReason | undefined = input.ai_disabled ? 'ai_disabled' : input.k_previous?.k_stopped;

    // ── R ──
    for (const table of input.tables) {
      const result = emptyResult(table);
      if (table.set_aside) {
        results.push(this.setAsideResult(result, table));
        continue;
      }
      const person = this.personOutcome(result, table, input, specs);
      if (person?.done) {
        results.push(person.done);
        continue;
      }
      const byPerson = !!person?.rule;
      const rule =
        person?.rule ??
        ruleLevel(table, this.ruleOptions(input, specs));
      // A header shape is a guess from a few words: it leaves a resolved
      // target card so the person can move the table to a module (M1).
      const correctable = rule.kind !== 'target' && rule.via === 'headers';
      if (rule.kind === 'deferred') {
        const out = this.deferredResult(result, rule.deferred_kind, rule.entry, 'rule', rule.profile?.system);
        if (correctable) out.decisions = [this.kindCard(specs, `${DEFERRED_CHOICE_PREFIX}${rule.deferred_kind}`, 'rule', 1)];
        results.push(out);
        continue;
      }
      if (rule.kind === 'unsupported') {
        const out = this.unsupportedResult(result, rule.unsupported_kind, 'rule', rule.profile?.system);
        // Its rows are not staged: the header is what lets Revisar say why it does not load.
        const said = rule.history_column ? table.table?.columns.find((c) => c.header === rule.history_column) : undefined;
        if (said) out.column_map = [{ column: said.header, column_index: said.index, field: null, confidence: 1, decided_by: 'rule', history: true }];
        if (correctable) out.decisions = [this.kindCard(specs, `${UNSUPPORTED_CHOICE_PREFIX}${rule.unsupported_kind}`, 'rule', 1, false, rule.locked)];
        if (rule.locked) out.stock_history = true;
        results.push(out);
        continue;
      }
      if (!table.table) {
        // Mandatory L work (§3.3): classified with the first accepted batch.
        if (rule.target) {
          result.target = { key: rule.target, decided_by: byPerson ? 'user' : 'rule', confidence: rule.confidence };
          // A high-impact movement always asks (D13): L classifies it with its batch.
          const spec = specs.find((s) => s.key === rule.target);
          const movement = rule.movement && spec?.impact(rule.movement) !== 'high' ? rule.movement : null;
          result.movement = { ...result.movement, kind: movement, decided_by: movement ? 'rule' : null, confidence: movement ? 1 : null };
        }
        result.status = 'pending_ai';
        results.push(result);
        continue;
      }
      // What says it is history only gets here as the purchases the person sent
      // to «Compras» (D18): Revisar does not read the table again.
      result.stock_history = byPerson && stockHistoryKind(table, this.ruleOptions(input, specs)) !== null;
      work.push(this.startWork(table, rule, specs, byPerson));
      results.push(result);
    }

    // The products of past sales in a sheet of their own (§18.3, u6-06): as any
    // other history, no module takes them and nobody is asked.
    const sold = saleLineTables(input.tables, results);
    for (const w of work.filter(({ input: table, rule }) => sold.sales.has(table.table_id) && !rule.profile)) {
      const at = results.findIndex((r) => r.table_id === w.input.table_id);
      results[at] = {
        ...this.unsupportedResult(emptyResult(w.input), 'historical_sales', 'rule'),
        decisions: [this.kindCard(specs, `${UNSUPPORTED_CHOICE_PREFIX}historical_sales`, 'rule', 1, false, true)],
        stock_history: true,
      };
      work.splice(work.indexOf(w), 1);
    }
    // «No.» may be the number of the sale or count the rows of a list: what the person already said stays.
    for (const [at, w] of work.entries()) {
      if (!sold.asked.has(w.input.table_id) || w.rule.profile || w.targetBy === 'user') continue;
      const { candidates } = w.rule;
      const open: Extract<RuleOutcome, { kind: 'target' }> = { kind: 'target', target: null, decided_by: null, confidence: null, columns: new Map(), exact: new Set(), format_ops: [], candidates, undecided: true };
      work[at] = this.startWork(w.input, open, specs);
    }

    // ── C ──
    for (const w of work) {
      // It may be history: only the person picks its module.
      if (w.rule.undecided) continue;
      // A settled table still looks: a confirmed choice beats R's synonym guesses.
      const guessed = [...w.state.values()].some((c) => c.decided_by === 'rule' && c.confidence !== null && c.confidence < 1);
      if (this.isSettled(w) && !guessed && !w.rule.deduced) continue;
      await this.applyCache(w, input, specs);
    }

    // ── K ──
    for (const w of work) {
      const plan = this.kPlan(w, specs, input.context_hint ?? null);
      if (!plan) continue;
      if (kStopped) {
        w.userReason = kStopped;
        continue;
      }
      if (priorCalls + k.calls >= IMPORT_CASCADE_MAX_K_CALLS) {
        kStopped = 'call_cap';
        w.userReason = 'call_cap';
        continue;
      }
      const check = await this.quota.check(input.store_id);
      if (!check.allowed) {
        kStopped = 'pool_paused';
        w.userReason = 'pool_paused';
        continue;
      }
      const set = buildKQuestions(plan, specs, this.deferredKinds);
      const payload = buildClassifierPayload({
        table_id: w.input.table_id,
        table: { columns: w.columns as NormalizedColumn[], rows: w.rows as NormalizedRow[] },
        questions: set.typed,
      });
      const request = buildKRequest(set, input.context_hint);
      const budget = await this.classifier.openBudget(IMPORT_CLASSIFIER_PROFILE);
      const answer = await this.classifier.askPayload(IMPORT_CLASSIFIER_PROFILE, payload, request, { budget });
      const outcome = kCallOutcome(answer);
      if (answer.usage.requests > 0) k.calls += 1;
      if (outcome === 'platform') {
        // D3: the platform failed, not the plan. No charge, the rest goes to U.
        this.logger.warn(`IMPORT_CASCADE_K_PLATFORM_UNAVAILABLE run=${input.run_public_id} reason=${answer.reason}`);
        kStopped = 'platform_unavailable';
        w.userReason = 'platform_unavailable';
        continue;
      }
      if (answer.usage.requests > 0) {
        // Every call that reached the provider is charged (D1, §8.2 «cobra
        // las llamadas que de verdad hizo»), answered or not: the provider
        // bills it. Only the platform's own failure above goes free (D3).
        // Estimate (no usage reported): the whole prompt, payload AND questions.
        const promptChars = serializeClassifierPayload(payload).length + JSON.stringify(request).length;
        const charge = await this.quota.charge(
          input.store_id,
          { runPublicId: input.run_public_id, revision: input.revision, attempt: input.attempt, call: k.calls - 1 },
          { usage: answer.usage, promptChars },
        );
        k.tokens += charge.tokens;
        k.estimated = k.estimated || charge.estimated;
      }
      if (outcome === 'refused') {
        // One unusable answer only sends THIS table to U; K stops for the
        // run after K_MAX_BAD_ANSWERS in a row, as `unusable_answer`: the
        // model answered badly (and was charged, D1), the platform did not fail.
        this.logger.warn(`IMPORT_CASCADE_K_REFUSED run=${input.run_public_id} reason=${answer.reason}`);
        badAnswers += 1;
        w.userReason = 'unusable_answer';
        if (badAnswers >= K_MAX_BAD_ANSWERS) kStopped = 'unusable_answer';
        continue;
      }
      badAnswers = 0;
      w.payload = payload;
      this.readAnswers(w, set.typed.map((q) => q.id), answer);
      if (set.droppedColumns.length || set.droppedDoubts.length) w.userReason = 'question_cap';
    }

    // ── Assemble (U for what is left) ──
    for (const w of work) {
      const index = results.findIndex((r) => r.table_id === w.input.table_id);
      results[index] = this.assemble(results[index], w, input, specs);
    }

    return { tables: results.map((r) => this.withPayrollMark(r, input)), k, ...(kStopped ? { k_stopped: kStopped } : {}), ...(badAnswers ? { k_bad_answers: badAnswers } : {}) };
  }

  /** What level R reads with, also when it only says whether a table is history. */
  private ruleOptions(input: CascadeRunInput, specs: readonly CascadeTargetSpec[]): RuleLevelOptions {
    return {
      catalog: specs,
      profiles: this.profiles ?? null,
      deferredKinds: this.deferredKinds,
      contextHint: input.context_hint ?? null,
      today: input.today,
    };
  }

  /**
   * `is_payroll`, for the permission of the download, when nothing else kept
   * of the table says it: one of no module keeps no columns, and an advance to
   * employees may only be in the name of its sheet or in a title.
   */
  private withPayrollMark(result: CascadeTableResult, input: CascadeRunInput): CascadeTableResult {
    const kind = result.unsupported_kind ?? result.deferred_kind;
    if (result.is_payroll !== undefined || kind === SETTLED_PAYROLL.kind || kind === 'employee_advances') return result;
    const table = input.tables.find((t) => t.table_id === result.table_id);
    if (!table?.table) return result;
    const headers = table.table.columns.map((c) => c.header);
    const names = [table.sheet_name ?? tableNameOf(table.locator), ...(table.titles ?? [])];
    if (kind !== 'employees' && result.target.key !== 'employees' && namesPayroll(names)) return { ...result, is_payroll: true };
    const advances = mayHoldStaffAdvances([...names, ...headers]);
    // The kind already says a list of employees; what they owe, only its columns.
    const marked = kind ? advances || (kind !== 'employees' && hasPayrollHeaders(headers)) : advances && !mayHoldStaffAdvances(headers);
    return marked ? { ...result, is_payroll: true } : result;
  }

  /**
   * The catalog with the movements the scope opens (§16.1): cards, defaults,
   * K and the remembered mappings only ever see those.
   */
  private enabledSpecs(): CascadeTargetSpec[] {
    return this.catalog.list().map((spec) => ({
      key: spec.key,
      fields: spec.fields,
      required_groups: spec.required_groups,
      movements: spec.movements.filter((movement) => importMovementEnabled(movement)),
      impact: (movement) => spec.impact(movement),
    }));
  }

  // ─── The person's target (re-analysis) ────────────────────────────────────

  /**
   * The target the person already chose for this table, if any: a deferred /
   * unsupported kind settles the table (`done`); a module gives the R state
   * for THAT module (`rule`). A stale choice (kind no longer deferred, module
   * no longer in the catalog) is ignored and the levels decide again.
   */
  private personOutcome(
    result: CascadeTableResult,
    table: CascadeTableInput,
    input: CascadeRunInput,
    specs: readonly CascadeTargetSpec[],
  ): { done?: CascadeTableResult; rule?: Extract<RuleOutcome, { kind: 'target' }> } | null {
    const chosen = input.person_targets?.[cascadeTableRef(table.source_id, table.table_key)];
    if (!chosen) return null;
    // A choice from before u6-08: stock with a batch is the initial stock while its module is off.
    const off = chosen.startsWith(DEFERRED_CHOICE_PREFIX) ? (chosen.slice(DEFERRED_CHOICE_PREFIX.length) as ImportDeferredKind) : null;
    const value = (off && IMPORT_DEFERRED_TAKEN_BY[off]) ?? chosen;
    const personCard = (): CascadeDecisionDraft => ({
      ...this.kindCard(specs, value, 'rule', null),
      suggested: null,
      suggested_by: null,
      chosen_by: 'user',
    });
    if (value.startsWith(DEFERRED_CHOICE_PREFIX)) {
      const kind = value.slice(DEFERRED_CHOICE_PREFIX.length) as ImportDeferredKind;
      const entry = this.deferredKinds[kind];
      if (!entry) return null;
      const done = this.deferredResult(result, kind, entry, 'user');
      done.target.confidence = null;
      done.decisions = [personCard()];
      return { done };
    }
    if (value.startsWith(UNSUPPORTED_CHOICE_PREFIX)) {
      const kind = value.slice(UNSUPPORTED_CHOICE_PREFIX.length);
      if (!isImportUnsupportedKind(kind)) return null;
      const done = this.unsupportedResult(result, kind, 'user');
      done.target.confidence = null;
      done.decisions = [personCard()];
      return { done };
    }
    // A corrected file that turned out to be history does not follow the old choice (§18.3).
    const history = stockHistoryKind(table, this.ruleOptions(input, specs));
    if (history && !isChosenHistoryTarget(history, value)) return null;
    const spec = specs.find((s) => s.key === value && !this.deferredKinds[s.key as ImportDeferredKind]);
    return spec ? { rule: forcedTargetRule(table, spec) } : null;
  }

  // ─── R state ──────────────────────────────────────────────────────────────

  private startWork(
    input: CascadeTableInput,
    rule: Extract<RuleOutcome, { kind: 'target' }>,
    specs: readonly CascadeTargetSpec[],
    byPerson = false,
  ): WorkTable {
    const columns = input.table!.columns;
    const rows = input.table!.rows;
    const dataColumns = columns.filter((c) => hasData(c.index, rows)).map((c) => c.index);
    const state = new Map<number, ColumnState>();
    for (const column of columns) {
      if (!dataColumns.includes(column.index))
        state.set(column.index, { field: null, decided_by: 'rule', confidence: 1, fixed: true });
    }
    const supplierColumns = columns.filter((c) => isSupplierDataHeader(c.header)).map((c) => c.index);
    const w: WorkTable = {
      input,
      columns,
      rows,
      dataColumns,
      rule,
      target: null,
      targetBy: null,
      targetConfidence: null,
      movement: null,
      movementBy: null,
      movementConfidence: null,
      state,
      kColumns: new Map(),
      doubts: formatDoubts(columns, rows),
      kFormats: new Map(),
      formatOps: [...rule.format_ops],
      payload: null,
      supplierColumns,
    };
    if (rule.target) {
      this.setTarget(w, rule.target, byPerson ? 'user' : rule.decided_by ?? 'rule', rule.confidence, specs);
      if (rule.movement) {
        w.movement = rule.movement;
        w.movementBy = 'rule';
        w.movementConfidence = rule.profile ? 1 : null;
      }
      for (const [index, field] of rule.columns) {
        if (state.get(index)?.fixed) continue;
        state.set(index, {
          // A profile's known column without a field: not imported (u2-12).
          field: field === IMPORT_IGNORE_COLUMN ? null : field,
          decided_by: 'rule',
          confidence: rule.exact.has(index) ? 1 : RULE_SYNONYM_CONFIDENCE,
          ...(rule.profile ? {} : this.askPrice(w, index, field, rule.target, specs, rule)),
        });
      }
    }
    // Profile formats resolved these doubts already.
    const resolvedByRule = new Set(w.formatOps.map((op) => op.column_index));
    w.doubts = w.doubts.filter((d) => !resolvedByRule.has(d.index));
    return w;
  }

  /** The doubt of the title of a column R takes for a price or a cost, if any. */
  private askPrice(w: WorkTable, index: number, field: string, target: ImportTargetKey, specs: readonly CascadeTargetSpec[], by: Pick<RuleCandidate, 'exact' | 'rivals'>): { ask?: PriceTitleDoubt } {
    if (by.rivals?.has(index)) return { ask: 'rival' };
    if (by.exact.has(index)) return {};
    const spec = specs.find((s) => s.key === target)?.fields.find((f) => f.key === field);
    const ask = priceTitleDoubt(w.columns.find((c) => c.index === index)?.header ?? '', spec, target) ?? (isClosedTarget(target) ? 'unlisted' : null);
    return ask ? { ask } : {};
  }

  private setTarget(
    w: WorkTable,
    target: ImportTargetKey,
    by: Decider,
    confidence: number | null,
    specs: readonly CascadeTargetSpec[],
  ): void {
    w.target = target;
    w.targetBy = by;
    w.targetConfidence = confidence;
    // §18.4.1: the supplier of a product is not loaded from its column (no
    // suppliers table is derived from it). The columns stay unmapped, without
    // a card, and the table says how to load suppliers.
    if (isProductTarget(target)) {
      for (const index of w.supplierColumns) {
        w.state.set(index, { field: null, decided_by: 'rule', confidence: 1, fixed: true });
      }
      // The unit of each row goes with its quantity (u5-55): it is no field, and nobody is asked for one.
      for (const column of w.columns) {
        if (!w.state.has(column.index) && !w.rule.columns.has(column.index) && isUnitColumn(column.header, columnCells(column.index, w.rows))) {
          w.state.set(column.index, { field: null, decided_by: 'rule', confidence: 1, fixed: true });
        }
      }
    }
  }

  /** Every data column has a field, the target and its movement are known. */
  private isSettled(w: WorkTable): boolean {
    return (
      !!w.target &&
      !!w.movement &&
      w.dataColumns.every((index) => w.state.has(index)) &&
      w.doubts.length === 0
    );
  }

  // ─── C ────────────────────────────────────────────────────────────────────

  private async applyCache(w: WorkTable, input: CascadeRunInput, specs: readonly CascadeTargetSpec[]): Promise<void> {
    if (!this.cache) return;
    const hit = await this.cache.lookup({
      store_id: input.store_id,
      headers: w.columns.map((c) => c.header),
      format: w.input.format,
      requiredGroupsFor: (target) => specs.find((s) => s.key === target)?.required_groups ?? null,
    });
    if (!hit) return;
    // R decided another target: R wins, the remembered mapping does not apply.
    // Unless R only deduced it because nothing said otherwise (u5-54): the
    // person already did, for these same headers.
    const overrules = !!w.target && w.target !== hit.target_key;
    if (overrules && !w.rule.deduced) return;
    const spec = specs.find((s) => s.key === hit.target_key);
    // Remembered while its target was on: today it does not load (§5.6).
    if (!spec || this.deferredKinds[spec.key]) return;
    // Deciding the target needs the same coverage R asks for: one or two
    // generic remembered headers («Nombre») never pick the module alone.
    if ((!w.target || overrules) && hit.columns.size < Math.max(1, w.dataColumns.length) * RULE_MIN_COVERAGE) return;
    if (overrules) {
      // Nothing R mapped was for this module.
      for (const [index, column] of w.state) if (!column.fixed) w.state.delete(index);
      w.movement = null;
      w.movementBy = null;
      w.target = null;
    }
    if (!w.target) this.setTarget(w, hit.target_key, 'cache', 1, specs);
    // The remembered movement beats R's default (never a profile's own).
    const remembered = hit.movement && spec.movements.includes(hit.movement) ? hit.movement : null;
    if (remembered && !w.rule.profile) {
      w.movement = remembered;
      w.movementBy = 'cache';
      w.movementConfidence = 1;
    } else if (!w.movement) {
      w.movement = defaultMovement(spec) ?? null;
      w.movementBy = w.movement ? 'rule' : null;
      w.movementConfidence = null;
    }
    const fields = new Set(spec.fields.map((f) => f.key));
    for (const [index, field] of hit.columns) {
      const current = w.state.get(index);
      // A confirmed choice beats R's synonym guess (0,95), never an exact
      // label, a Vendix template or a source profile (confidence 1).
      if (current?.fixed || (current?.decided_by === 'rule' && current.confidence === 1) || !fields.has(field)) continue;
      w.state.set(index, { field, decided_by: 'cache', confidence: 1 });
    }
    w.cacheHit = hit;
    // Only an applied hit counts as use (180-day purge «sin uso»).
    await this.cache.touch(input.store_id, hit.entry_id);
  }

  // ─── K ────────────────────────────────────────────────────────────────────

  /** What K would be asked about this table; `null` when nothing is open. */
  private kPlan(w: WorkTable, specs: readonly CascadeTargetSpec[], hint: ImportTargetKey | null) {
    if (w.rule.undecided) return null;
    // R's own template is enough (§3.3): never an AI call, the rest is U.
    if (w.rule.source_system === VENDIX_TEMPLATE_SYSTEM && w.targetBy === 'rule') return null;
    const askTarget = !w.target;
    const spec = w.target ? specs.find((s) => s.key === w.target) : undefined;
    const bySpecKey = (key: ImportTargetKey | null | undefined) => (key ? specs.find((s) => s.key === key) : undefined);
    // Column questions offer the fields of the likely targets: R's top
    // candidates; without them the context hint first, then the most common
    // modules (never the catalog order, which starts with accounting).
    const fallback = [hint, ...K_DEFAULT_FIELD_TARGETS].filter((key, i, all) => !!key && all.indexOf(key) === i);
    const keys: (ImportTargetKey | null)[] = w.rule.candidates.length
      ? w.rule.candidates.map((c) => c.key)
      : fallback;
    const candidates: CascadeTargetSpec[] = askTarget
      ? keys
          .map((key) => bySpecKey(key))
          .filter((x): x is CascadeTargetSpec => !!x)
          .slice(0, K_CANDIDATE_TARGETS)
      : spec
        ? [spec]
        : [];
    // The movement is asked only when K's answer can decide it: a target
    // whose movements are all high impact keeps the card open anyway (D13).
    const allHigh = !!spec && spec.movements.every((m) => spec.impact(m) === 'high');
    const mixed = !!spec && !allHigh && spec.movements.some((m) => spec.impact(m) === 'high');
    const movements =
      spec && spec.movements.length > 1 && !allHigh && (!w.movement || (mixed && w.movementBy !== 'cache' && !w.rule.profile))
        ? spec.movements
        : [];
    const columns = candidates.length ? w.dataColumns.filter((index) => !w.state.has(index)) : [];
    if (!askTarget && movements.length <= 1 && columns.length === 0 && w.doubts.length === 0) return null;
    return { askTarget, fieldSpecs: candidates, movements, columns, doubts: w.doubts };
  }

  private readAnswers(w: WorkTable, ids: string[], answer: Parameters<typeof readKAnswer>[0]): void {
    for (const id of ids) {
      const read = readKAnswer(answer, id);
      if (id === 'target') w.kTarget = read;
      else if (id === 'movement') w.kMovement = read;
      else if (id.startsWith('col_')) w.kColumns.set(Number(id.slice(4)), read);
      else if (id.startsWith('fmt_')) w.kFormats.set(Number(id.slice(4)), read);
    }
  }

  // ─── Assembly (U) ─────────────────────────────────────────────────────────

  private deferredResult(
    result: CascadeTableResult,
    kind: ImportDeferredKind,
    entry: ImportDeferredKindEntry,
    by: Decider,
    sourceSystem?: string,
  ): CascadeTableResult {
    return {
      ...result,
      status: 'deferred',
      deferred_kind: kind,
      deferred: entry,
      target: { key: null, decided_by: by, confidence: by === 'rule' ? 1 : null },
      ...(sourceSystem ? { source_system: sourceSystem } : {}),
    };
  }

  private unsupportedResult(
    result: CascadeTableResult,
    kind: CascadeTableResult['unsupported_kind'] & string,
    by: Decider,
    sourceSystem?: string,
  ): CascadeTableResult {
    return {
      ...result,
      status: 'unsupported',
      unsupported_kind: kind,
      target: { key: null, decided_by: by, confidence: by === 'rule' ? 1 : null },
      ...(sourceSystem ? { source_system: sourceSystem } : {}),
    };
  }

  /**
   * A table nobody classifies (u6-21a). Its headers only go through the
   * signatures of employees and payroll, for the permission of the download,
   * and are not stored; those of a hidden sheet, with its name and, when it has
   * no header, the text of its first rows. The name of a hidden sheet is
   * stored masked: nobody sees it in the workbook.
   */
  private setAsideResult(result: CascadeTableResult, table: CascadeTableInput): CascadeTableResult {
    const headers = (table.table?.columns ?? []).map((c) => c.header);
    if (table.set_aside !== 'hidden_sheet') {
      return { ...result, is_payroll: hasPayrollHeaders(headers), status: 'skipped', ignored_reason: 'totals' };
    }
    const is_payroll = hiddenSheetMayBePayroll({
      headers,
      sheet: table.sheet_name ?? table.locator,
      rows: (table.table?.rows ?? []).map((row) => row.cells.map((cell) => cell.raw)),
    });
    return { ...this.unsupportedResult({ ...result, is_payroll }, 'hidden_sheet', 'rule'), locator: maskClassifierText(table.locator) };
  }

  private targetOptions(specs: readonly CascadeTargetSpec[]): ImportDecisionOption[] {
    return specs
      // A format target is never a choice: no table becomes an electronic document.
      .filter((s) => !this.deferredKinds[s.key as ImportDeferredKind] && !IMPORT_FORMAT_TARGETS.has(s.key))
      .map((s) => ({ value: s.key, label: IMPORT_TARGET_LABELS[s.key] }));
  }

  /**
   * Target card of a table recognised as deferred / unsupported
   * (`deferred:<kind>` / `unsupported:<kind>`), resolved: the person can move
   * it to a module of the catalog from Revisar, unless it is history (§18.3).
   * It never counts in `can_confirm` (the table is outside it).
   */
  private kindCard(
    specs: readonly CascadeTargetSpec[],
    value: string,
    by: 'rule' | 'classifier',
    confidence: number | null,
    /** K is not sure: every module stays on the card. */
    doubtful = false,
    /** It is history, whatever its kind is called. */
    locked = false,
  ): CascadeDecisionDraft {
    const kind = value.startsWith(UNSUPPORTED_CHOICE_PREFIX) ? value.slice(UNSUPPORTED_CHOICE_PREFIX.length) : null;
    const history = locked || (!doubtful && (isPastStock(kind) || (by === 'rule' && kind === 'other')));
    const label = value.startsWith(DEFERRED_CHOICE_PREFIX)
      ? IMPORT_DEFERRED_LABELS[value.slice(DEFERRED_CHOICE_PREFIX.length) as ImportDeferredKind]
      : IMPORT_UNSUPPORTED_LABELS[value.slice(UNSUPPORTED_CHOICE_PREFIX.length) as keyof typeof IMPORT_UNSUPPORTED_LABELS];
    return {
      kind: 'target',
      impact: 'low',
      status: 'resolved',
      options: [
        ...this.targetOptions(specs).filter((option) => !history || isChosenHistoryTarget(kind, option.value)),
        { value, label: label ?? value },
      ],
      suggested: value,
      suggested_by: by,
      chosen: value,
      chosen_by: 'suggested',
      confidence,
    };
  }

  private assemble(
    base: CascadeTableResult,
    w: WorkTable,
    input: CascadeRunInput,
    specs: readonly CascadeTargetSpec[],
  ): CascadeTableResult {
    const result: CascadeTableResult = { ...base, decisions: [], notices: [] };
    if (w.payload) {
      result.classifier_payload = w.payload;
      result.classifier_payload_sha256 = classifierPayloadSha256(w.payload);
    }
    const reason: CascadeUserReason = w.userReason ?? 'not_asked';

    // K said the table is deferred / unsupported. Same confidence × impact
    // rule as any suggestion (§3.3): ≥ 0,5 → no staging, no L, no U, with a
    // resolved card to move it back; below → the table stays classified with
    // an OPEN target card that carries the suggestion.
    let kindSuggestion: { value: string; confidence: number | null } | null = null;
    if (w.kTarget?.kind === 'choice') {
      const value = w.kTarget.value;
      const confidence = w.kTarget.confidence;
      const resolved = decisionStatus({ confidence, impact: 'low', suggested: true }) === 'resolved';
      if (value.startsWith(DEFERRED_CHOICE_PREFIX)) {
        const kind = value.slice(DEFERRED_CHOICE_PREFIX.length) as ImportDeferredKind;
        const entry = this.deferredKinds[kind];
        if (entry && resolved) {
          const out = this.deferredResult(result, kind, entry, 'classifier');
          out.target.confidence = confidence;
          out.decisions = [this.kindCard(specs, value, 'classifier', confidence)];
          return out;
        }
        if (entry) kindSuggestion = { value, confidence };
      }
      if (value.startsWith(UNSUPPORTED_CHOICE_PREFIX)) {
        const kind = value.slice(UNSUPPORTED_CHOICE_PREFIX.length);
        if (isImportUnsupportedKind(kind) && resolved) {
          const out = this.unsupportedResult(result, kind, 'classifier');
          out.target.confidence = confidence;
          out.decisions = [this.kindCard(specs, value, 'classifier', confidence)];
          return out;
        }
        if (isImportUnsupportedKind(kind)) kindSuggestion = { value, confidence };
      }
    }

    // Nobody knows what it is, neither R nor K: only kept, and the person may
    // still say which module it is of (§18.3). It is not history: that is what
    // tells it from a voucher of `other`, which goes to no module.
    if (!w.target && w.rule.unknown && !kindSuggestion && w.kTarget?.kind !== 'choice') {
      const out = this.unsupportedResult(result, 'other', 'rule');
      out.target.confidence = null;
      out.decisions = [this.kindCard(specs, `${UNSUPPORTED_CHOICE_PREFIX}other`, 'rule', null, true)];
      return out;
    }

    // ── Target ──
    let spec = w.target ? specs.find((s) => s.key === w.target) : undefined;
    const options = this.targetOptions(specs);
    /** The target card is open: columns are hints for it, never decided. */
    let targetOpen = false;
    const lowConfidenceTarget =
      w.kTarget?.kind === 'uncertain' ||
      (w.kTarget?.kind === 'choice' && decisionStatus({ confidence: w.kTarget.confidence, impact: 'low', suggested: true }) === 'open');
    if (!w.target && kindSuggestion) {
      targetOpen = true;
      result.decisions.push({
        ...this.kindCard(specs, kindSuggestion.value, 'classifier', kindSuggestion.confidence, true),
        status: 'open',
        chosen: null,
        chosen_by: null,
        details: { reason: 'low_confidence' },
      });
    } else if (!w.target) {
      const k = w.kTarget;
      const suggestion =
        k?.kind === 'choice' ? specs.find((s) => s.key === k.value && !this.deferredKinds[s.key as ImportDeferredKind]) : undefined;
      if (suggestion) {
        const impact = suggestion.movements.every((m) => suggestion.impact(m) === 'high') ? 'high' : 'low';
        const confidence = k!.kind === 'choice' ? k!.confidence : null;
        const deterministic = w.rule.candidates[0]?.key === suggestion.key;
        const status = decisionStatus({ confidence, impact, suggested: true, matchesDeterministic: deterministic });
        result.decisions.push({
          kind: 'target',
          impact,
          status,
          options,
          suggested: suggestion.key,
          suggested_by: 'classifier',
          chosen: status === 'resolved' ? suggestion.key : null,
          chosen_by: status === 'resolved' ? 'suggested' : null,
          confidence,
        });
        spec = suggestion;
        if (status === 'resolved') this.setTarget(w, suggestion.key, 'classifier', confidence, specs);
        else {
          targetOpen = true;
          // High-impact targets are open whatever the confidence (D13).
          if (lowConfidenceTarget) result.decisions[result.decisions.length - 1].details = { reason: 'low_confidence' };
        }
        // R's synonyms for the target K chose fill the columns K left open
        // (only once the target is decided: an open card decides nothing).
        const candidate = status === 'resolved' ? w.rule.candidates.find((c) => c.key === suggestion.key) : undefined;
        for (const [index, field] of candidate?.columns ?? []) {
          const current = w.state.get(index);
          if (current?.fixed || w.kColumns.get(index)?.kind === 'choice') continue;
          w.state.set(index, {
            field,
            decided_by: 'rule',
            confidence: candidate!.exact.has(index) ? 1 : RULE_SYNONYM_CONFIDENCE,
            ...this.askPrice(w, index, field, suggestion.key, specs, candidate!),
          });
        }
      } else {
        result.decisions.push({
          kind: 'target',
          impact: 'low',
          status: 'open',
          options,
          suggested: null,
          suggested_by: null,
          chosen: null,
          chosen_by: null,
          details: { reason: lowConfidenceTarget ? 'low_confidence' : reason },
        });
      }
    }
    result.target = {
      key: w.target,
      decided_by: w.target ? w.targetBy : 'user',
      confidence: w.target ? w.targetConfidence : null,
      ...(w.target ? {} : { reason: lowConfidenceTarget ? 'low_confidence' : reason }),
    };
    if (w.rule.source_system && w.target === w.rule.target) result.source_system = w.rule.source_system;
    if (spec) result.required_groups = spec.required_groups.map((g) => [...g]);

    // ── Movement ── (stock and accounting always ask, §3.3 / D13)
    if (spec && w.target) {
      let suggested: MovementKind | null = w.movement;
      let suggestedBy: Decider | null = w.movementBy;
      let confidence: number | null = w.movementConfidence;
      if (w.kMovement?.kind === 'choice' && spec.movements.includes(w.kMovement.value as MovementKind)) {
        const keepRule = w.movementBy === 'rule' && !!w.rule.profile;
        if (!keepRule) {
          suggested = w.kMovement.value as MovementKind;
          suggestedBy = 'classifier';
          confidence = w.kMovement.confidence;
        }
      }
      if (!suggested) {
        suggested = defaultMovement(spec) ?? null;
        suggestedBy = suggested ? 'rule' : null;
      }
      const high = !!suggested && spec.impact(suggested) === 'high';
      const movementOptions = spec.movements.map((m) => ({ value: m, label: IMPORT_MOVEMENT_LABELS[m] }));
      if (high) {
        result.decisions.push({
          kind: 'movement',
          impact: 'high',
          status: 'open',
          options: movementOptions,
          suggested,
          suggested_by: suggestedBy === 'classifier' ? 'classifier' : suggestedBy === 'cache' ? 'cache' : 'rule',
          chosen: null,
          chosen_by: null,
          confidence,
        });
        result.movement = { kind: null, decided_by: null, confidence: null, alternatives: [...spec.movements] };
      } else if (suggestedBy === 'classifier') {
        const status = decisionStatus({ confidence, impact: 'low', suggested: true, matchesDeterministic: suggested === defaultMovement(spec) });
        result.decisions.push({
          kind: 'movement',
          impact: 'low',
          status,
          options: movementOptions,
          suggested,
          suggested_by: 'classifier',
          chosen: status === 'resolved' ? suggested : null,
          chosen_by: status === 'resolved' ? 'suggested' : null,
          confidence,
        });
        result.movement = {
          kind: status === 'resolved' ? suggested : null,
          decided_by: status === 'resolved' ? 'classifier' : null,
          confidence: status === 'resolved' ? confidence : null,
          alternatives: spec.movements.filter((m) => m !== suggested),
        };
      } else {
        result.movement = {
          kind: suggested,
          decided_by: suggestedBy,
          confidence,
          alternatives: spec.movements.filter((m) => m !== suggested),
        };
      }
    }

    // ── Columns ──
    const fieldKeys = new Set(spec?.fields.map((f) => f.key) ?? []);
    const highTarget = !!spec && spec.movements.every((m) => spec!.impact(m) === 'high');
    const columnOptions: ImportDecisionOption[] = [
      ...(spec?.fields ?? []).map((f) => ({ value: f.key, label: f.label })),
      { value: IMPORT_IGNORE_COLUMN, label: IMPORT_IGNORE_COLUMN_LABEL },
    ];
    const columnMap: CascadeColumnDecision[] = [];
    const usedFields = new Set<string>();
    for (const s of w.state.values()) if (s.field && (!s.ask || s.ask === 'rival')) usedFields.add(s.field);
    for (const column of w.columns) {
      const at = { column: column.header, column_index: column.index };
      const current = w.state.get(column.index);
      if (current && !current.ask) {
        columnMap.push({ ...at, field: current.field, confidence: current.confidence, decided_by: current.decided_by });
        continue;
      }
      const k = current ? undefined : w.kColumns.get(column.index);
      const kField = k?.kind === 'choice' ? k.value : null;
      const ignore = kField === IMPORT_IGNORE_COLUMN;
      // «No importar esta columna» is a suggestion like any field: same
      // confidence × impact rule (§3.3), never decided on a high-impact
      // target (D13) nor while the target card is open.
      if (spec && kField && (ignore || (fieldKeys.has(kField) && !usedFields.has(kField) && !neverTakes(column.header, kField)))) {
        const impact = highTarget ? 'high' : 'low';
        const confidence = k!.kind === 'choice' ? k!.confidence : null;
        const status = targetOpen ? 'open' : decisionStatus({ confidence, impact, suggested: true });
        result.decisions.push({
          kind: 'column',
          ...at,
          impact,
          status,
          options: columnOptions,
          suggested: kField,
          suggested_by: 'classifier',
          chosen: status === 'resolved' ? kField : null,
          chosen_by: status === 'resolved' ? 'suggested' : null,
          confidence,
          ...(status === 'open' && !targetOpen && impact === 'low' ? { details: { reason: 'low_confidence' } } : {}),
        });
        if (status === 'resolved' && !ignore) usedFields.add(kField);
        columnMap.push({
          ...at,
          field: status === 'resolved' && !ignore ? kField : null,
          confidence: status === 'resolved' ? confidence : null,
          decided_by: status === 'resolved' ? 'classifier' : 'user',
        });
        continue;
      }
      columnMap.push({ ...at, field: null, confidence: null, decided_by: 'user' });
      // Without a known target there are no fields to offer: the column is
      // asked once the person picks the target (re-analysis for that target)
      // or set in the Columnas panel (D20).
      if (!spec) continue;
      // U: «Elige tú».
      result.decisions.push({
        kind: 'column',
        ...at,
        impact: highTarget ? 'high' : 'low',
        status: 'open',
        options: columnOptions,
        suggested: null,
        suggested_by: null,
        chosen: null,
        chosen_by: null,
        details: { reason: k?.kind === 'uncertain' ? 'low_confidence' : reason },
      });
    }

    // Stock columns inside a non-inventory table always ask (§5.3.2 b, D13).
    if (spec && !highTarget) {
      for (const entry of columnMap) {
        if (entry.field && STOCK_FIELDS.has(entry.field)) {
          result.decisions.push({
            kind: 'column_movement',
            column: entry.column,
            column_index: entry.column_index,
            ...(entry.split_of !== undefined ? { split_of: entry.split_of } : {}),
            impact: 'high',
            status: 'open',
            options: [
              ...STOCK_MOVEMENTS.filter((m) => importMovementEnabled(m)).map((m) => ({ value: m, label: IMPORT_MOVEMENT_LABELS[m] })),
              { value: IMPORT_IGNORE_COLUMN, label: IMPORT_IGNORE_COLUMN_LABEL },
            ],
            suggested: null,
            suggested_by: null,
            chosen: null,
            chosen_by: null,
          });
        }
      }
    }

    // ── Format (D19 with K, D20 by hand) ──
    const formatOps = [...w.formatOps];
    for (const doubt of w.doubts) {
      const k = w.kFormats.get(doubt.index);
      const fieldOfColumn = columnMap.find((c) => c.column_index === doubt.index)?.field ?? null;
      const impact = highTarget || (fieldOfColumn && STOCK_FIELDS.has(fieldOfColumn)) ? 'high' : 'low';
      const options = formatOptionLabels(doubt);
      const details = {
        format_kind: doubt.kind,
        ...(doubt.separator ? { separator: doubt.separator } : {}),
        ...(doubt.unit ? { unit: doubt.unit } : {}),
      };
      if (k?.kind === 'choice' && options.some((o) => o.value === k.value)) {
        const status = decisionStatus({ confidence: k.confidence, impact, suggested: true });
        result.decisions.push({
          kind: 'format',
          column: doubt.header,
          column_index: doubt.index,
          impact,
          status,
          options,
          suggested: k.value,
          suggested_by: 'classifier',
          chosen: status === 'resolved' ? k.value : null,
          chosen_by: status === 'resolved' ? 'suggested' : null,
          confidence: k.confidence,
          details,
        });
        const op = status === 'resolved' ? formatOpForChoice(doubt, k.value) : null;
        if (op) {
          formatOps.push(op);
          if (op.op === 'split') this.addSplitColumn(columnMap, op, spec, highTarget, result.decisions);
        } else if (status === 'open') {
          result.doubtful_columns.push(doubt.header);
        }
        continue;
      }
      result.decisions.push({
        kind: 'format',
        column: doubt.header,
        column_index: doubt.index,
        impact,
        status: 'open',
        options,
        suggested: null,
        suggested_by: null,
        chosen: null,
        chosen_by: null,
        details: { ...details, reason: k?.kind === 'uncertain' ? 'low_confidence' : reason },
      });
      result.doubtful_columns.push(doubt.header);
    }

    // A date column nobody ordered is staged in the order it was read with;
    // that order travels as a suggestion, so its dates are always ISO in the
    // preview and whoever knows better only changes the order (§7.7).
    for (const doubt of w.doubts) {
      if (doubt.kind !== 'date_order' || formatOps.some((op) => op.column_index === doubt.index)) continue;
      const order = w.columns.find((c) => c.index === doubt.index)?.date_order;
      if (order) formatOps.push({ op: 'date_order', column: doubt.header, column_index: doubt.index, order });
    }

    result.column_map = columnMap;
    result.format_ops = formatOps;

    // ── Notices ──
    const notices: CascadeNotice[] = [];
    if (input.context_hint && w.target && w.target !== input.context_hint) {
      notices.push({ key: IMPORT_CASCADE_NOTICES.contextMismatch, params: { target: IMPORT_TARGET_LABELS[w.target] } });
    }
    if (w.rule.profile && w.target === w.rule.target) {
      notices.push({
        key: IMPORT_CASCADE_NOTICES.sourceSystemDetected,
        params: { system: w.rule.profile.label, target: IMPORT_TARGET_LABELS[w.target!] },
      });
    }
    // «Recordado»: the cache decided the target, the movement or a column.
    const cacheDecided =
      w.targetBy === 'cache' ||
      (w.movementBy === 'cache' && result.movement.decided_by === 'cache') ||
      columnMap.some((c) => c.decided_by === 'cache');
    if (w.cacheHit && cacheDecided) {
      result.cache_hit = { entry_id: w.cacheHit.entry_id, remembered_at: w.cacheHit.remembered_at };
      notices.push({ key: IMPORT_CASCADE_NOTICES.remembered, params: { date: w.cacheHit.remembered_at } });
    } else if (w.cacheHit) {
      result.cache_hit = { entry_id: w.cacheHit.entry_id, remembered_at: w.cacheHit.remembered_at };
    }
    if (result.doubtful_columns.length) notices.push({ key: IMPORT_CASCADE_NOTICES.doubtfulFormat });

    const suppliers = w.target && isProductTarget(w.target) ? w.supplierColumns.filter((index) => w.dataColumns.includes(index)) : [];
    if (suppliers.length) {
      notices.push({ key: IMPORT_CASCADE_NOTICES.supplierColumnNotLoaded });
      result.supplier_columns = suppliers;
    }
    for (const [key, doubt] of [[IMPORT_CASCADE_NOTICES.priceTotal, 'total'], [IMPORT_CASCADE_NOTICES.priceTax, 'tax']] as const) {
      const titles = w.columns.filter((c) => w.state.get(c.index)?.ask === doubt).map((c) => `«${c.header}»`);
      if (titles.length) notices.push({ key, params: { columns: titles.join(', ') } });
    }
    const counted = columnMap.find((c) => isCountUsed(c.column, c.field));
    const others = counted ? columnMap.filter((c) => !c.field && isOtherCount(c.column)).map((c) => `«${c.column}»`) : [];
    if (counted && others.length) notices.push({ key: IMPORT_CASCADE_NOTICES.countUsed, params: { used: `«${counted.column}»`, columns: others.join(', ') } });
    result.notices = notices;
    return result;
  }

  /** The second column of an accepted split, mapped by the target's synonyms. */
  private addSplitColumn(
    columnMap: CascadeColumnDecision[],
    op: Extract<CascadeFormatOp, { op: 'split' }>,
    spec: CascadeTargetSpec | undefined,
    highTarget: boolean,
    decisions: CascadeDecisionDraft[],
  ): void {
    const part = op.into[1];
    if (!part) return;
    // A header already in the table («Talla» next to «Camisa roja talla M»)
    // still gets its own column, under a distinct name.
    let header = part;
    for (let n = 2; columnMap.some((c) => c.column === header); n++) header = `${part} (${n})`;
    const used = new Set(columnMap.map((c) => c.field).filter(Boolean) as string[]);
    const synonyms: Record<string, string[]> = {};
    for (const field of spec?.fields ?? []) {
      if (!used.has(field.key)) synonyms[field.key] = [...(field.synonyms ?? []), field.label];
    }
    // The same rule as the columns of the file: «INC» does not take the rate next to «Valor IVA».
    const titles = [...columnMap.map((c) => c.column), header];
    const field = mapColumnsBySynonyms([header], synonyms, (name, key) => takesColumn(name, key, titles)).get(header) ?? null;
    const at = columnMap.findIndex((c) => c.column_index === op.column_index);
    const splitOf = columnMap[at]?.column_index ?? undefined;
    const base = { column_index: null, column: header, ...(splitOf !== undefined && splitOf !== null ? { split_of: splitOf } : {}) };
    const entry: CascadeColumnDecision = field
      ? { ...base, field, confidence: RULE_SYNONYM_CONFIDENCE, decided_by: 'rule' }
      : { ...base, field: null, confidence: null, decided_by: 'user' };
    columnMap.splice(at + 1, 0, entry);
    const splitAt = splitOf !== undefined && splitOf !== null ? { split_of: splitOf } : {};
    // Same rule as every other column: stock inside a non-inventory table asks (D13).
    if (field && spec && !highTarget && STOCK_FIELDS.has(field)) {
      decisions.push({
        kind: 'column_movement',
        column: header,
        column_index: null,
        ...splitAt,
        impact: 'high',
        status: 'open',
        options: [
          ...STOCK_MOVEMENTS.filter((m) => importMovementEnabled(m)).map((m) => ({ value: m, label: IMPORT_MOVEMENT_LABELS[m] })),
          { value: IMPORT_IGNORE_COLUMN, label: IMPORT_IGNORE_COLUMN_LABEL },
        ],
        suggested: null,
        suggested_by: null,
        chosen: null,
        chosen_by: null,
      });
    }
    if (!field && spec) {
      decisions.push({
        kind: 'column',
        column: header,
        column_index: null,
        ...splitAt,
        impact: highTarget ? 'high' : 'low',
        status: 'open',
        options: [
          ...spec.fields.map((f) => ({ value: f.key, label: f.label })),
          { value: IMPORT_IGNORE_COLUMN, label: IMPORT_IGNORE_COLUMN_LABEL },
        ],
        suggested: null,
        suggested_by: null,
        chosen: null,
        chosen_by: null,
      });
    }
  }
}
