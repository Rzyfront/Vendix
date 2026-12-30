/**
 * K · Classifier (§3.3, §3.4, §7.7): typed `choice` questions, ALL the
 * questions of one table in ONE call (target, movement, undecided columns
 * and one `format` question per doubtful column), over the masked
 * `ClassifierPayload` of u2-01. This file only builds the questions and
 * reads the answers; the call, the pool check / charge and the per-run
 * ceiling live in `ImportCascadeService`. Pure.
 */
import {
  MAX_CRITERIA_PER_QUESTION,
  MAX_QUESTIONS_PER_CALL,
  UNCERTAIN_CHOICE,
  type ClassifierBatchResult,
  type ClassifierChoiceQuestion,
  type ClassifierDegradation,
  type ClassifierPayloadRequest,
  type ClassifierQuestions,
} from '../../../../../ai-engine/classifier/classifier-client.service';
import {
  IMPORT_ARCHIVE_KINDS,
  isImportUnsupportedKind,
  type ImportDeferredKind,
  type ImportDeferredKindEntry,
  type ImportTargetKey,
  type MovementKind,
} from '../../contracts/imports-contract';
import type { TypedQuestion } from '../../contracts/import-target-handler.types';
import { isClassifierSafeText } from '../masker';
import { formatCriteria, type FormatDoubt } from './format-ops';
import { IMPORT_DEFERRED_TAKEN_BY, IMPORT_FORMAT_TARGETS, type CascadeTargetSpec } from './target-catalog';
import {
  IMPORT_DEFERRED_LABELS,
  IMPORT_IGNORE_COLUMN,
  IMPORT_MOVEMENT_LABELS,
  IMPORT_TARGET_DESCRIPTIONS,
  IMPORT_TARGET_LABELS,
  IMPORT_UNSUPPORTED_DESCRIPTIONS,
  IMPORT_UNSUPPORTED_LABELS,
} from './target-labels';

/** Telemetry label of a cascade K call (never user content). */
export const CASCADE_K_LABEL = 'import_cascade_table';

export const CASCADE_K_INSTRUCTIONS =
  'Clasificas una tabla que una tienda quiere importar a Vendix. Recibes sus encabezados y unas filas de muestra con los datos personales enmascarados. Responde cada pregunta solo con una de sus opciones y decide por el contenido de la tabla.';

/** Context hint as DATA for K (D11): app copy with the module label only. */
export function contextHintInstruction(hint: ImportTargetKey): string {
  return `La persona abrió el importador desde el módulo ${IMPORT_TARGET_LABELS[hint]}. Es solo una pista: si la tabla trae otros datos, elige el módulo que corresponde a su contenido.`;
}

const TARGET_INSTRUCTIONS = '¿Qué datos trae esta tabla? Elige el módulo de Vendix al que corresponden.';
const MOVEMENT_INSTRUCTIONS = '¿Qué se debe hacer con estas filas en el módulo de la tabla?';
const COLUMN_INSTRUCTIONS = '¿Qué campo de Vendix trae la columna indicada en esta pregunta?';
const FORMAT_INSTRUCTIONS = '¿Cómo se debe leer la columna indicada en esta pregunta?';
const IGNORE_CRITERION = 'La columna no corresponde a ningún campo de la lista: no importarla.';

export const DEFERRED_CHOICE_PREFIX = 'deferred:';
export const UNSUPPORTED_CHOICE_PREFIX = 'unsupported:';

/** What K is asked about one table. */
export interface KTablePlan {
  /** Ask the target: the catalog, plus the deferred / unsupported choices. */
  askTarget: boolean;
  /** Fields offered to the column questions (the target's, or the top candidates'). */
  fieldSpecs: readonly CascadeTargetSpec[];
  /** Movement options, when the movement is asked. */
  movements: readonly MovementKind[];
  /** Column indexes asked (with data, not decided by R / C). */
  columns: readonly number[];
  doubts: readonly FormatDoubt[];
}

/** The questions of one call and the typed mirror the payload carries. */
export interface KQuestionSet {
  questions: Record<string, ClassifierChoiceQuestion>;
  typed: TypedQuestion[];
  /** Column indexes and doubts that did not fit the call (→ U). */
  droppedColumns: number[];
  droppedDoubts: FormatDoubt[];
}

/** Criteria whose texts are not app-safe are dropped (rule 9 refuses the whole call). */
function safeCriteria(criteria: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [choice, text] of Object.entries(criteria)) {
    // Room for the two choices added after: `ignore` (columns) and the
    // client's `uncertain`. One criterion too many refuses the whole call.
    if (Object.keys(out).length >= MAX_CRITERIA_PER_QUESTION - 2) break;
    if (isClassifierSafeText(choice) && isClassifierSafeText(text)) out[choice] = text;
  }
  return out;
}

function targetCriteria(
  catalog: readonly CascadeTargetSpec[],
  deferredKinds: Readonly<Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>>,
): Record<string, string> {
  const criteria: Record<string, string> = {};
  for (const spec of catalog) {
    // A format target is decided by its format, never by what a table says.
    if (deferredKinds[spec.key as ImportDeferredKind] || IMPORT_FORMAT_TARGETS.has(spec.key)) continue;
    criteria[spec.key] = `${IMPORT_TARGET_LABELS[spec.key]}: ${IMPORT_TARGET_DESCRIPTIONS[spec.key]}`;
  }
  for (const kind of Object.keys(deferredKinds) as ImportDeferredKind[]) {
    // Also an archive kind (warehouses until O6): one choice, never two for the same data.
    if (isImportUnsupportedKind(kind)) continue;
    // Its data go to a module that is on (batches until O6): that one is the choice.
    if ((IMPORT_DEFERRED_TAKEN_BY[kind] ?? '') in criteria) continue;
    const description = IMPORT_TARGET_DESCRIPTIONS[kind as ImportTargetKey] ?? IMPORT_DEFERRED_LABELS[kind];
    criteria[`${DEFERRED_CHOICE_PREFIX}${kind}`] = `${IMPORT_DEFERRED_LABELS[kind]}: ${description}`;
  }
  for (const kind of IMPORT_ARCHIVE_KINDS) {
    // Set by the reader (u6-21a), never by the content of the table.
    if (kind === 'hidden_sheet') continue;
    // Its module is on (warehouses, u6-07): one choice, never two for the same data.
    if (kind in criteria) continue;
    criteria[`${UNSUPPORTED_CHOICE_PREFIX}${kind}`] =
      `${IMPORT_UNSUPPORTED_LABELS[kind]}: ${IMPORT_UNSUPPORTED_DESCRIPTIONS[kind]}`;
  }
  return safeCriteria(criteria);
}

function fieldCriteria(specs: readonly CascadeTargetSpec[]): Record<string, string> {
  const criteria: Record<string, string> = {};
  for (const spec of specs) {
    for (const field of spec.fields) {
      if (!(field.key in criteria)) {
        criteria[field.key] = field.description ? `${field.label}. ${field.description}` : field.label;
      }
    }
  }
  const safe = safeCriteria(criteria);
  safe[IMPORT_IGNORE_COLUMN] = IGNORE_CRITERION;
  return safe;
}

/**
 * Builds the questions of one table, at most `MAX_QUESTIONS_PER_CALL`:
 * target, movement, columns, then formats. What does not fit goes to U.
 */
export function buildKQuestions(
  plan: KTablePlan,
  catalog: readonly CascadeTargetSpec[],
  deferredKinds: Readonly<Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>>,
): KQuestionSet {
  const questions: Record<string, ClassifierChoiceQuestion> = {};
  const typed: TypedQuestion[] = [];
  const add = (id: string, kind: TypedQuestion['kind'], instructions: string, criteria: Record<string, string>, column?: number): boolean => {
    if (typed.length >= MAX_QUESTIONS_PER_CALL || Object.keys(criteria).length === 0) return false;
    questions[id] = { instructions, criteria, allowUncertain: true };
    typed.push({ id, kind, ...(column !== undefined ? { column } : {}), options: Object.keys(criteria) });
    return true;
  };

  if (plan.askTarget) add('target', 'target', TARGET_INSTRUCTIONS, targetCriteria(catalog, deferredKinds));
  if (plan.movements.length > 1) {
    const criteria: Record<string, string> = {};
    for (const m of plan.movements) criteria[m] = IMPORT_MOVEMENT_LABELS[m];
    add('movement', 'movement', MOVEMENT_INSTRUCTIONS, safeCriteria(criteria));
  }
  const fields = fieldCriteria(plan.fieldSpecs);
  const droppedColumns: number[] = [];
  for (const index of plan.columns) {
    if (!add(`col_${index}`, 'column', COLUMN_INSTRUCTIONS, fields, index)) droppedColumns.push(index);
  }
  const droppedDoubts: FormatDoubt[] = [];
  for (const doubt of plan.doubts) {
    const criteria = safeCriteria(formatCriteria(doubt));
    if (!add(`fmt_${doubt.index}`, 'format', FORMAT_INSTRUCTIONS, criteria, doubt.index))
      droppedDoubts.push(doubt);
  }
  return { questions, typed, droppedColumns, droppedDoubts };
}

/** The request of `askPayload` for one table (only app copy outside the payload). */
export function buildKRequest(
  set: KQuestionSet,
  contextHint: ImportTargetKey | null | undefined,
): ClassifierPayloadRequest<ClassifierQuestions> {
  const instructions = contextHint
    ? `${CASCADE_K_INSTRUCTIONS} ${contextHintInstruction(contextHint)}`
    : CASCADE_K_INSTRUCTIONS;
  return { label: CASCADE_K_LABEL, instructions, questions: set.questions };
}

/** One answer of K, read. */
export type KAnswer =
  | { kind: 'choice'; value: string; confidence: number | null }
  | { kind: 'uncertain' }
  | { kind: 'missing' };

export function readKAnswer(
  result: ClassifierBatchResult<ClassifierQuestions>,
  id: string,
): KAnswer {
  const verdict = result.answers?.[id];
  if (!verdict) return { kind: 'missing' };
  if ('reason' in verdict) {
    return verdict.reason === 'low_confidence' ? { kind: 'uncertain' } : { kind: 'missing' };
  }
  if (verdict.value === UNCERTAIN_CHOICE) return { kind: 'uncertain' };
  return { kind: 'choice', value: verdict.value, confidence: verdict.confidence };
}

/** Whole-call degradations caused by the platform provider (D3: never a plan limit). */
const PLATFORM_FAILURES: ReadonlySet<ClassifierDegradation> = new Set<ClassifierDegradation>([
  'not_configured',
  'inactive',
  'no_api_key',
  'host_not_allowed',
  'config_error',
  'no_model',
  'adapter_unsupported',
  'turn_cap',
  'timeout',
  'network_error',
  'http_error',
]);

/**
 * `ok`: answers usable (and charged). `platform`: the provider failed, no
 * charge, K stops for the run (D3). `refused`: this call's answer is unusable
 * (request refused without I/O, an invalid answer or a model refusal): only
 * this table goes to U; the cascade stops K after repeated ones. A refused
 * call that reached the provider (`requests > 0`) is still charged (D1); one
 * refused before any I/O is not.
 * `turn_cap` counts as the platform: the profile's per-turn limit is the
 * provider configuration, never a plan limit.
 */
export function kCallOutcome(
  result: ClassifierBatchResult<ClassifierQuestions>,
): 'ok' | 'platform' | 'refused' {
  if (!result.reason || result.reason === 'low_confidence') return 'ok';
  return PLATFORM_FAILURES.has(result.reason) ? 'platform' : 'refused';
}
