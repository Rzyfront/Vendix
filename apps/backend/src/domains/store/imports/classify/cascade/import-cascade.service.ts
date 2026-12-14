import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { mapColumnsBySynonyms } from '@common/ai-ingest/sheets/column-mapper';
import { ClassifierClientService } from '../../../../../ai-engine/classifier/classifier-client.service';
import {
  IMPORT_DEFERRED_KINDS,
  type Decider,
    type ImportDecisionOption,
  type ImportDeferredKind,
  type ImportDeferredKindEntry,
  type ImportFormatOp,
  type ImportTargetKey,
  type MovementKind,
  isImportUnsupportedKind,
} from '../../contracts/imports-contract';
import { IMPORT_CLASSIFIER_PROFILE } from '../../ai/import-ai.constants';
import { ImportClassifierQuotaService } from '../../ai/import-classifier-quota.service';
import type { NormalizedColumn, NormalizedRow } from '../../normalize/normalize.types';
import { MappingCacheService, type MappingCacheHit } from '../mapping-cache.service';
import { buildClassifierPayload, classifierPayloadSha256, serializeClassifierPayload } from '../payload-builder';
import type {
  CascadeColumnDecision,
  CascadeDecisionDraft,
  CascadeNotice,
  CascadeRunInput,
  CascadeRunResult,
  CascadeTableInput,
  CascadeTableResult,
  CascadeUserReason,
} from './cascade.types';
import { IMPORT_CASCADE_MAX_K_CALLS } from './cascade.types';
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
import { formatDoubts, formatOpForChoice, formatOptionLabels, splitSecondColumn, type FormatDoubt } from './format-ops';
import { RULE_SYNONYM_CONFIDENCE, defaultMovement, ruleLevel, type RuleOutcome } from './rule-level';
import { SUPPLIER_DOCUMENT_HEADERS, SUPPLIER_NAME_HEADERS, findHeader } from './signatures';
import { ImportCascadePersistenceService } from './cascade-persistence.service';
import { ImportSourceProfileRegistry } from './source-profiles';
import { CascadeTargetCatalog, type CascadeTargetSpec } from './target-catalog';
import {
  IMPORT_CASCADE_NOTICES,
  IMPORT_IGNORE_COLUMN,
  IMPORT_IGNORE_COLUMN_LABEL,
  IMPORT_MOVEMENT_LABELS,
  IMPORT_TARGET_LABELS,
} from './target-labels';

/**
 * Deferred kinds the cascade recognises (SP4). Defaults to
 * `IMPORT_DEFERRED_KINDS` of u0-03; specs inject their own list (e.g. with
 * `bank_statement` after u3-14 removed it).
 */
export const IMPORT_CASCADE_DEFERRED_KINDS = Symbol('IMPORT_CASCADE_DEFERRED_KINDS');
export type CascadeDeferredKinds = Readonly<Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>>;

/** Fields of a non-inventory target that move stock: `column_movement` card (§5.3.2 b). */
const STOCK_FIELDS = new Set(['stock_quantity', 'stock', 'initial_stock', 'quantity_on_hand']);
const STOCK_MOVEMENTS: MovementKind[] = ['initial_stock', 'stock_count', 'stock_adjustment'];
/** Column questions offer the fields of at most this many candidate targets. */
const K_CANDIDATE_TARGETS = 3;

interface ColumnState {
  field: string | null;
  decided_by: Decider;
  confidence: number | null;
  /** Pre-decided outside the target (derived supplier columns, empty columns). */
  fixed?: boolean;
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
  formatOps: ImportFormatOp[];
  cacheHit?: MappingCacheHit;
  /** Why the parts K did not decide fell to U. */
  userReason?: CascadeUserReason;
  /** Outcome forced by K: `deferred:<kind>` / `unsupported:<kind>`. */
  forced?: CascadeTableResult['status'];
  forcedKind?: string;
  payload: ReturnType<typeof buildClassifierPayload> | null;
  supplierColumns: { name: number; document: number };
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
   * Classifies the run, writes `import_tables` / `import_decisions`
   * (idempotent per source) and remembers in the store cache every table
   * whose target was decided without the person (§3.3 level C). Called by
   * the analysis lane (u2-03) inside the job's tenant context.
   */
  async run(input: CascadeRunInput): Promise<CascadeRunResult & { table_ids: Map<string, bigint> }> {
    const result = await this.classify(input);
    const table_ids = this.persistence
      ? await this.persistence.persist(
          {
            run_id: input.run_id,
            run_public_id: input.run_public_id,
            store_id: input.store_id,
            organization_id: input.organization_id,
            user_id: input.user_id,
          },
          result,
        )
      : new Map<string, bigint>();
    await this.rememberDecided(input, result);
    return { ...result, table_ids };
  }

  /** Level C learns: header keys → fields of every table decided without U. */
  private async rememberDecided(input: CascadeRunInput, result: CascadeRunResult): Promise<void> {
    if (!this.cache) return;
    for (const table of result.tables) {
      if (table.status !== 'classified' || table.derived || !table.target.key) continue;
      if (table.target.decided_by === 'user') continue;
      const source = input.tables.find((t) => t.table_id === table.table_id)?.table;
      if (!source) continue;
      const columns = new Map<number, string>();
      for (const entry of table.column_map) {
        if (entry.column_index === null || !entry.field || entry.decided_by === 'user') continue;
        columns.set(entry.column_index, entry.field);
      }
      await this.cache.remember({
        store_id: input.store_id,
        organization_id: input.organization_id,
        headers: source.columns.map((c) => c.header),
        format: table.format,
        target_key: table.target.key,
        movement: table.movement.kind,
        columns,
      });
    }
  }

  /** Classifies every table of the run. Never throws for lack of AI. */
  async classify(input: CascadeRunInput): Promise<CascadeRunResult> {
    const specs = this.catalog.list();
    const results: CascadeTableResult[] = [];
    const work: WorkTable[] = [];
    const k = { calls: 0, tokens: 0, estimated: false };
    let kStopped: CascadeUserReason | undefined = input.ai_disabled ? 'ai_disabled' : undefined;

    // ── R ──
    for (const table of input.tables) {
      const result = emptyResult(table);
      const rule = ruleLevel(table, {
        catalog: specs,
        profiles: this.profiles ?? null,
        deferredKinds: this.deferredKinds,
        contextHint: input.context_hint ?? null,
      });
      if (rule.kind === 'deferred') {
        results.push(this.deferredResult(result, rule.deferred_kind, rule.entry, 'rule', rule.profile?.system));
        continue;
      }
      if (rule.kind === 'unsupported') {
        results.push(this.unsupportedResult(result, rule.unsupported_kind, 'rule', rule.profile?.system));
        continue;
      }
      if (!table.table) {
        // Mandatory L work (§3.3): classified with the first accepted batch.
        if (rule.target) {
          result.target = { key: rule.target, decided_by: 'rule', confidence: rule.confidence };
          result.movement = { ...result.movement, kind: rule.movement ?? null, decided_by: rule.movement ? 'rule' : null, confidence: 1 };
        }
        result.status = 'pending_ai';
        results.push(result);
        continue;
      }
      const w = this.startWork(table, rule, specs);
      work.push(w);
      results.push(result);
    }

    // ── C ──
    for (const w of work) {
      if (this.isSettled(w)) continue;
      await this.applyCache(w, input, specs);
    }

    // ── K ──
    for (const w of work) {
      const plan = this.kPlan(w, specs);
      if (!plan) continue;
      if (kStopped) {
        w.userReason = kStopped;
        continue;
      }
      if (k.calls >= IMPORT_CASCADE_MAX_K_CALLS) {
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
      if (outcome === 'refused') {
        this.logger.warn(`IMPORT_CASCADE_K_REFUSED run=${input.run_public_id} reason=${answer.reason}`);
        w.userReason = 'not_asked';
        continue;
      }
      if (answer.usage.requests > 0) {
        const charge = await this.quota.charge(
          input.store_id,
          { runPublicId: input.run_public_id, revision: input.revision, attempt: input.attempt, call: k.calls - 1 },
          { usage: answer.usage, promptChars: serializeClassifierPayload(payload).length },
        );
        k.tokens += charge.tokens;
        k.estimated = k.estimated || charge.estimated;
      }
      w.payload = payload;
      this.readAnswers(w, set.typed.map((q) => q.id), answer);
      if (set.droppedColumns.length || set.droppedDoubts.length) w.userReason = 'call_cap';
    }

    // ── Assemble (U for what is left) ──
    for (const w of work) {
      const index = results.findIndex((r) => r.table_id === w.input.table_id);
      const assembled = this.assemble(results[index], w, input, specs);
      results.splice(index, 1, ...assembled);
    }

    return { tables: results, k, ...(kStopped ? { k_stopped: kStopped } : {}) };
  }

  // ─── R state ──────────────────────────────────────────────────────────────

  private startWork(
    input: CascadeTableInput,
    rule: Extract<RuleOutcome, { kind: 'target' }>,
    specs: readonly CascadeTargetSpec[],
  ): WorkTable {
    const columns = input.table!.columns;
    const rows = input.table!.rows;
    const dataColumns = columns.filter((c) => hasData(c.index, rows)).map((c) => c.index);
    const state = new Map<number, ColumnState>();
    for (const column of columns) {
      if (!dataColumns.includes(column.index))
        state.set(column.index, { field: null, decided_by: 'rule', confidence: 1, fixed: true });
    }
    const headers = columns.map((c) => c.header);
    const supplierColumns = {
      name: findHeader(headers, SUPPLIER_NAME_HEADERS),
      document: findHeader(headers, SUPPLIER_DOCUMENT_HEADERS),
    };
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
      this.setTarget(w, rule.target, rule.decided_by ?? 'rule', rule.confidence, specs);
      if (rule.movement) {
        w.movement = rule.movement;
        w.movementBy = 'rule';
        w.movementConfidence = rule.profile ? 1 : null;
      }
      for (const [index, field] of rule.columns) {
        if (state.get(index)?.fixed) continue;
        state.set(index, {
          field,
          decided_by: 'rule',
          confidence: rule.exact.has(index) ? 1 : RULE_SYNONYM_CONFIDENCE,
        });
      }
    }
    // Profile formats resolved these doubts already.
    const resolvedByRule = new Set(w.formatOps.map((op) => op.column));
    w.doubts = w.doubts.filter((d) => !resolvedByRule.has(d.header));
    return w;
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
    // Supplier columns of a products table derive the suppliers table (§5.3.1).
    if (target === 'products' && specs.some((s) => s.key === 'suppliers')) {
      for (const index of [w.supplierColumns.name, w.supplierColumns.document]) {
        if (index >= 0) w.state.set(index, { field: null, decided_by: 'rule', confidence: 1, fixed: true });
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
    if (w.target && w.target !== hit.target_key) return;
    const spec = specs.find((s) => s.key === hit.target_key);
    if (!spec) return;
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
      if (current?.fixed || current?.decided_by === 'rule' || !fields.has(field)) continue;
      w.state.set(index, { field, decided_by: 'cache', confidence: 1 });
    }
    w.cacheHit = hit;
  }

  // ─── K ────────────────────────────────────────────────────────────────────

  /** What K would be asked about this table; `null` when nothing is open. */
  private kPlan(w: WorkTable, specs: readonly CascadeTargetSpec[]) {
    const askTarget = !w.target;
    const spec = w.target ? specs.find((s) => s.key === w.target) : undefined;
    const candidates = askTarget
      ? (w.rule.candidates.length
          ? w.rule.candidates.slice(0, K_CANDIDATE_TARGETS).map((c) => specs.find((s) => s.key === c.key)!)
          : specs.slice(0, K_CANDIDATE_TARGETS)
        ).filter(Boolean)
      : spec
        ? [spec]
        : [];
    const highImpactSpec = !!spec && spec.movements.some((m) => spec.impact(m) === 'high');
    const movements =
      spec && spec.movements.length > 1 && (!w.movement || highImpactSpec) ? spec.movements : [];
    const columns = w.dataColumns.filter((index) => !w.state.has(index));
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

  private targetOptions(specs: readonly CascadeTargetSpec[]): ImportDecisionOption[] {
    return specs
      .filter((s) => !this.deferredKinds[s.key as ImportDeferredKind])
      .map((s) => ({ value: s.key, label: IMPORT_TARGET_LABELS[s.key] }));
  }

  private assemble(
    base: CascadeTableResult,
    w: WorkTable,
    input: CascadeRunInput,
    specs: readonly CascadeTargetSpec[],
  ): CascadeTableResult[] {
    const result: CascadeTableResult = { ...base, decisions: [], notices: [] };
    if (w.payload) {
      result.classifier_payload = w.payload;
      result.classifier_payload_sha256 = classifierPayloadSha256(w.payload);
    }
    const reason: CascadeUserReason = w.userReason ?? 'not_asked';

    // K said the table is deferred / unsupported: no staging, no L, no U.
    if (w.kTarget?.kind === 'choice') {
      const value = w.kTarget.value;
      if (value.startsWith(DEFERRED_CHOICE_PREFIX)) {
        const kind = value.slice(DEFERRED_CHOICE_PREFIX.length) as ImportDeferredKind;
        const entry = this.deferredKinds[kind];
        if (entry) return [this.deferredResult(result, kind, entry, 'classifier')];
      }
      if (value.startsWith(UNSUPPORTED_CHOICE_PREFIX)) {
        const kind = value.slice(UNSUPPORTED_CHOICE_PREFIX.length);
        if (isImportUnsupportedKind(kind)) return [this.unsupportedResult(result, kind, 'classifier')];
      }
    }

    // ── Target ──
    let spec = w.target ? specs.find((s) => s.key === w.target) : undefined;
    const options = this.targetOptions(specs);
    if (!w.target) {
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
        // R's synonyms for the target K chose fill the columns K left open.
        const candidate = w.rule.candidates.find((c) => c.key === suggestion.key);
        for (const [index, field] of candidate?.columns ?? []) {
          const current = w.state.get(index);
          if (current?.fixed || w.kColumns.get(index)?.kind === 'choice') continue;
          w.state.set(index, {
            field,
            decided_by: 'rule',
            confidence: candidate!.exact.has(index) ? 1 : RULE_SYNONYM_CONFIDENCE,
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
          details: { reason: k?.kind === 'uncertain' ? 'low_confidence' : reason },
        });
      }
    }
    result.target = {
      key: w.target,
      decided_by: w.target ? w.targetBy : 'user',
      confidence: w.target ? w.targetConfidence : null,
      ...(w.target ? {} : { reason: w.kTarget?.kind === 'uncertain' ? 'low_confidence' : reason }),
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
    for (const s of w.state.values()) if (s.field) usedFields.add(s.field);
    for (const column of w.columns) {
      const current = w.state.get(column.index);
      if (current) {
        columnMap.push({ column_index: column.index, column: column.header, field: current.field, confidence: current.confidence, decided_by: current.decided_by });
        continue;
      }
      const k = w.kColumns.get(column.index);
      const kField = k?.kind === 'choice' ? k.value : null;
      if (kField === IMPORT_IGNORE_COLUMN) {
        columnMap.push({ column_index: column.index, column: column.header, field: null, confidence: k!.kind === 'choice' ? k!.confidence : null, decided_by: 'classifier' });
        continue;
      }
      if (kField && fieldKeys.has(kField) && !usedFields.has(kField)) {
        const impact = highTarget ? 'high' : 'low';
        const confidence = k!.kind === 'choice' ? k!.confidence : null;
        const status = decisionStatus({ confidence, impact, suggested: true });
        result.decisions.push({
          kind: 'column',
          column: column.header,
          impact,
          status,
          options: columnOptions,
          suggested: kField,
          suggested_by: 'classifier',
          chosen: status === 'resolved' ? kField : null,
          chosen_by: status === 'resolved' ? 'suggested' : null,
          confidence,
        });
        if (status === 'resolved') usedFields.add(kField);
        columnMap.push({
          column_index: column.index,
          column: column.header,
          field: status === 'resolved' ? kField : null,
          confidence: status === 'resolved' ? confidence : null,
          decided_by: status === 'resolved' ? 'classifier' : 'user',
        });
        continue;
      }
      // U: «Elige tú».
      result.decisions.push({
        kind: 'column',
        column: column.header,
        impact: highTarget ? 'high' : 'low',
        status: 'open',
        options: columnOptions,
        suggested: null,
        suggested_by: null,
        chosen: null,
        chosen_by: null,
        details: { reason: k?.kind === 'uncertain' ? 'low_confidence' : reason },
      });
      columnMap.push({ column_index: column.index, column: column.header, field: null, confidence: null, decided_by: 'user' });
    }

    // Stock columns inside a non-inventory table always ask (§5.3.2 b, D13).
    if (spec && !highTarget) {
      for (const entry of columnMap) {
        if (entry.field && STOCK_FIELDS.has(entry.field)) {
          result.decisions.push({
            kind: 'column_movement',
            column: entry.column,
            impact: 'high',
            status: 'open',
            options: [
              ...STOCK_MOVEMENTS.map((m) => ({ value: m, label: IMPORT_MOVEMENT_LABELS[m] })),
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
      const fieldOfColumn = columnMap.find((c) => c.column === doubt.header)?.field ?? null;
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
          if (op.op === 'split') this.addSplitColumn(columnMap, op, spec, result.decisions);
        } else if (status === 'open') {
          result.doubtful_columns.push(doubt.header);
        }
        continue;
      }
      result.decisions.push({
        kind: 'format',
        column: doubt.header,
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
    if (w.cacheHit && w.targetBy === 'cache') {
      result.cache_hit = { entry_id: w.cacheHit.entry_id, remembered_at: w.cacheHit.remembered_at };
      notices.push({ key: IMPORT_CASCADE_NOTICES.remembered, params: { date: w.cacheHit.remembered_at } });
    } else if (w.cacheHit) {
      result.cache_hit = { entry_id: w.cacheHit.entry_id, remembered_at: w.cacheHit.remembered_at };
    }
    if (result.doubtful_columns.length) notices.push({ key: IMPORT_CASCADE_NOTICES.doubtfulFormat });

    const out: CascadeTableResult[] = [result];
    const derived = this.derivedSuppliers(result, w, specs);
    if (derived) {
      notices.push({ key: IMPORT_CASCADE_NOTICES.productSupplierLinkLater });
      out.push(derived);
    }
    result.notices = notices;
    return out;
  }

  /** The second column of an accepted split, mapped by the target's synonyms. */
  private addSplitColumn(
    columnMap: CascadeColumnDecision[],
    op: Extract<ImportFormatOp, { op: 'split' }>,
    spec: CascadeTargetSpec | undefined,
    decisions: CascadeDecisionDraft[],
  ): void {
    const header = op.into[1];
    if (!header || columnMap.some((c) => c.column === header)) return;
    const used = new Set(columnMap.map((c) => c.field).filter(Boolean) as string[]);
    const synonyms: Record<string, string[]> = {};
    for (const field of spec?.fields ?? []) {
      if (!used.has(field.key)) synonyms[field.key] = [...(field.synonyms ?? []), field.label];
    }
    const field = mapColumnsBySynonyms([header], synonyms).get(header) ?? null;
    const at = columnMap.findIndex((c) => c.column === op.column);
    const splitOf = columnMap[at]?.column_index ?? undefined;
    const base = { column_index: null, column: header, ...(splitOf !== undefined && splitOf !== null ? { split_of: splitOf } : {}) };
    const entry: CascadeColumnDecision = field
      ? { ...base, field, confidence: RULE_SYNONYM_CONFIDENCE, decided_by: 'rule' }
      : { ...base, field: null, confidence: null, decided_by: 'user' };
    columnMap.splice(at + 1, 0, entry);
    if (!field && spec) {
      decisions.push({
        kind: 'column',
        column: header,
        impact: 'low',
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

  /**
   * A products table with a «Proveedor» column derives a suppliers table:
   * its distinct values are matched by NIT or name, or created (§5.3.1). The
   * product–supplier link itself arrives later (e2-07).
   */
  private derivedSuppliers(
    parent: CascadeTableResult,
    w: WorkTable,
    specs: readonly CascadeTargetSpec[],
  ): CascadeTableResult | null {
    if (parent.target.key !== 'products') return null;
    const suppliers = specs.find((s) => s.key === 'suppliers');
    if (!suppliers) return null;
    const { name, document } = w.supplierColumns;
    if (name < 0 && document < 0) return null;
    const fields = new Set(suppliers.fields.map((f) => f.key));
    const nameField = fields.has('name') ? 'name' : null;
    const documentField = ['tax_id', 'document_number'].find((f) => fields.has(f)) ?? null;
    const columnMap: CascadeColumnDecision[] = [];
    const matchBy: string[] = [];
    const fromColumns: string[] = [];
    if (document >= 0 && documentField) {
      columnMap.push({ column_index: document, column: w.columns[document].header, field: documentField, confidence: 1, decided_by: 'rule' });
      matchBy.push(documentField);
      fromColumns.push(w.columns[document].header);
    }
    if (name >= 0 && nameField) {
      columnMap.push({ column_index: name, column: w.columns[name].header, field: nameField, confidence: 1, decided_by: 'rule' });
      matchBy.push(nameField);
      fromColumns.push(w.columns[name].header);
    }
    if (columnMap.length === 0) return null;
    const movement = defaultMovement(suppliers) ?? null;
    return {
      ...emptyResult(w.input),
      table_id: `${parent.table_id}~suppliers`,
      table_key: `${parent.table_key}.suppliers`.slice(0, 64),
      target: { key: 'suppliers', decided_by: 'rule', confidence: 1 },
      movement: {
        kind: movement,
        decided_by: movement ? 'rule' : null,
        confidence: null,
        alternatives: suppliers.movements.filter((m) => m !== movement),
      },
      column_map: columnMap,
      derived: { from_table_id: parent.table_id, from_columns: fromColumns, match_by: matchBy, on_missing: 'create' },
      notices: [{ key: IMPORT_CASCADE_NOTICES.productSupplierLinkLater }],
      required_groups: suppliers.required_groups.map((g) => [...g]),
    };
  }
}
