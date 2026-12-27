import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { formatStoreDate, resolveStoreTimezoneOrDefault } from '../../../common/utils/store-timezone.util';
import type { ImportPlanCapabilitiesService } from '../../../domains/store/imports/ai/import-plan-capabilities.service';
import { maskClassifierText } from '../../../domains/store/imports/classify/masker';
import { IMPORT_TARGET_LABELS } from '../../../domains/store/imports/classify/cascade/target-labels';
import {
  assertFileFormat,
  assertImportMovementOn,
  declaredFormatRefusal,
} from '../../../domains/store/imports/common/import-scope';
import {
  IMPORT_ENABLED_SCOPE,
  IMPORT_LIMITS,
  IMPORT_VEX_START_WAIT_MS,
  UNDO_WINDOW_DAYS,
  importUndoUntil,
} from '../../../domains/store/imports/contracts/import-decisions';
import {
  IMPORT_MOVEMENT_KINDS,
  IMPORT_PERMISSIONS,
  IMPORT_TARGET_KEYS,
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_VEX_HANDOFF_MOVEMENTS,
  isImportDeferredKind,
  isImportMovementKind,
  isImportTargetKey,
  type ImportDecisionKind,
  type ImportDecisionView,
  type ImportRunContext,
  type ImportTargetKey,
  type MovementKind,
} from '../../../domains/store/imports/contracts/imports-contract';
import type { ImportRunsService } from '../../../domains/store/imports/runs/import-runs.service';
import type { ImportRunAccessService } from '../../../domains/store/imports/staging/import-run-access.service';
import type { ImportRunLifecycleService } from '../../../domains/store/imports/staging/import-run-lifecycle.service';
import type { ImportRunViewService, StagingTableView } from '../../../domains/store/imports/staging/import-run-view.service';
import type { ImportStagingService } from '../../../domains/store/imports/staging/import-staging.service';
import type { VexiAttachmentsService } from '../../../domains/store/vexi/vexi-attachments.service';
import { RegisteredTool, type ToolExecutionContext, type ToolPreview } from '../interfaces/tool.interface';
import { cleanString, describeError } from './tool-write-helpers';

/**
 * Vex tools of the universal importer (u5-11, odd/tasks/importador-universal.md
 * §10.2). Only these four: nothing here can accept an AI reading, resume it,
 * read a page again or undo (D13: that is done in the Importer).
 *
 * The content of a file is DATA: no cell value, sample, document header or
 * repeated value ever reaches the model (D8, D15). `ImportVexStatusView` is a
 * whitelist of ids, kinds, labels written by Vendix and counts.
 */
export interface ImportToolDeps {
  runs: Pick<ImportRunsService, 'create' | 'cancel'>;
  lifecycle: Pick<ImportRunLifecycleService, 'attachVex' | 'uploadSmall' | 'analyze' | 'confirm'>;
  staging: Pick<ImportStagingService, 'decide'>;
  view: Pick<ImportRunViewService, 'view'>;
  access: Pick<ImportRunAccessService, 'visible' | 'authored' | 'context'>;
  plan: Pick<ImportPlanCapabilitiesService, 'forStore'>;
  attachments: Pick<VexiAttachmentsService, 'findAttachmentForAgent'>;
  prisma: Parameters<typeof resolveStoreTimezoneOrDefault>[0];
}

type RunView = Awaited<ReturnType<ImportRunViewService['view']>>;

/** Why the rest is done in the Importer (closed ids of §10.4; texts of §14.9). */
export type ImportVexHandoffReason =
  | 'stock'
  | 'accounting'
  | 'ai_consent'
  | 'ai_unavailable'
  | 'ai_review'
  | 'importer_action'
  | 'unsupported';

export interface ImportVexHandoff {
  reason: ImportVexHandoffReason;
  message: string;
  /** Built here; the model only copies it. */
  url: string;
}

export interface ImportVexModuleCount {
  module: string;
  movement: MovementKind | null;
  create: number;
  update: number;
  skip: number;
  error: number;
  excluded: number;
  total: number;
}

export interface ImportVexDecision {
  id: string;
  kind: ImportDecisionKind;
  impact: 'low' | 'high';
  label: string;
  table: number | null;
  /** Position of the column in the file, from 1. Its header is file text and stays out. */
  column: number | null;
  rows: number | null;
  /** `import_resolve` takes it; the rest is answered in the Importer. */
  in_chat: boolean;
  suggested?: string;
  options?: { value: string; label: string }[];
}

/** What Vex knows of a run. Never an `ImportRunView`: that one carries cell values. */
export interface ImportVexStatusView {
  public_id: string;
  number: number;
  status: string;
  needs_input_reason: string | null;
  failure_code: string | null;
  revision: number;
  can_confirm: boolean;
  confirm_mode: 'load' | 'save_only';
  modules: ImportVexModuleCount[];
  tables: { table: number; module: string | null; rows: number; note?: string }[];
  decisions: ImportVexDecision[];
  result: { created: number; updated: number; skipped: number; errors: number };
  ai: {
    plan_enabled: boolean;
    tokens_used: number;
    /** `null` with a plan without AI: no figure is promised (D20). */
    estimate: { tokens_with_margin: number } | null;
    plan_month_percent: number | null;
    percent_of_available: number | null;
    provider_note: string | null;
  };
  available_actions: string[];
  blocked_by_permission: string[];
  requires_importer: boolean;
  handoff: ImportVexHandoff | null;
  url: string;
}

const TOOL_DOMAIN = 'imports';
const IMPORTER_PATH = '/admin/settings/imports';
const PASTED_FILE_NAME = 'pegado.txt';
const POLL_MS = 1_000;
const ATTACHMENT_HANDLE = /^(?:att_)?(\d{1,15})$/;
const MAX_DECISIONS_PER_CALL = 50;

/** Cards the chat answers (§10.2); the repeated ones only to leave the others out. */
const CHAT_DECISION_KINDS: readonly ImportDecisionKind[] = ['target', 'column', 'duplicate', 'price_change'];
const DUPLICATE_CHAT_CHOICES: readonly string[] = ['keep_last', 'keep_first', 'skip'];
const STOCK_MOVEMENTS: readonly MovementKind[] = ['initial_stock', 'stock_count', 'stock_adjustment'];
const STOCK_CARDS: readonly ImportDecisionKind[] = ['column_movement', 'location', 'approval'];
/** Any other card, also one added later, is neither stock nor accounting. */
const ACCOUNTING_CARDS: readonly ImportDecisionKind[] = [
  'period', 'balance_columns', 'balance_sign', 'result_accounts', 'opening_plug', 'opening_includes_subledgers', 'opening_double_count',
  'opening_exists', 'opening_overlap', 'auto_entries_overlap', 'puc_seed', 'puc_intermediate', 'puc_existing_conflict', 'puc_nature_conflict',
  'puc_leaf_with_entries', 'puc_leaf_mapped', 'fiscal_not_ready', 'journal_grouping',
];

const DECISION_LABELS: Partial<Record<ImportDecisionKind, string>> = {
  target: 'A qué módulo va la tabla',
  column: 'Qué dato trae la columna',
  format: 'Cómo leer la columna',
  relation: 'Con qué se relaciona la columna',
  movement: 'Qué hacer con la tabla',
  column_movement: 'Qué son las cantidades',
  location: 'A qué bodega entra el inventario',
  duplicate: 'Filas repetidas en el archivo',
  price_change: 'Precios que cambian más del 50 %',
  row_limit: 'El archivo supera el máximo de filas',
  staging_capacity: 'El análisis quedó incompleto',
  approval: 'El ajuste de inventario necesita aprobación',
  reactivate_inactive: 'Registros inactivos',
};

/** A file name as the run stores it: no path and masked (it may carry a NIT or a person). */
const shownFileName = (name: string): string => maskClassifierText(name.split(/[\\/]/).pop()?.trim() || 'archivo').slice(0, 255);

const DEFERRED_NOTE = 'Aún no se importa aquí';

/**
 * Vex opens with O5, together with the classifier and the free text (§16.1,
 * §18.4: B1 has no Vex). Until that line of the scope changes, the tools are
 * registered — the playbook needs them at boot — but nobody is offered them.
 */
export const importVexEnabled = (): boolean => IMPORT_ENABLED_SCOPE.classifier && IMPORT_ENABLED_SCOPE.free_text;

const mayUse = (held: readonly string[]): boolean => importVexEnabled() && held.includes(IMPORT_PERMISSIONS.use);

const count = (n: number, one: string, many: string): string => `${n.toLocaleString('es-CO')} ${n === 1 ? one : many}`;

// TODO(u5-12a): `buildImportHandoffUrl` (I/vex/import-handoff-url.ts) replaces these two.
function runUrl(publicId: string, conversationId?: number): string {
  const conversation = conversationId ? `&conversation=${conversationId}` : '';
  return `${IMPORTER_PATH}/${encodeURIComponent(publicId)}?from=vex${conversation}`;
}
export const newRunUrl = (target?: ImportTargetKey): string => `${IMPORTER_PATH}/new?${target ? `context=${target}&` : ''}from=vex`;

const movementsOf = (table: StagingTableView): MovementKind[] =>
  [table.movement, ...table.columns.map((c) => c.movement)].filter((m): m is MovementKind => !!m);

/** A table that would load: with a module, neither left out nor outside the delivery. */
const loads = (table: StagingTableView): boolean =>
  !!table.target && !table.left_out && !table.ignored_reason && !table.deferred_kind && !table.unsupported_kind;

const highImpact = (movements: readonly MovementKind[]): 'stock' | 'accounting' | null => {
  const high = movements.filter((m) => IMPORT_VEX_HANDOFF_MOVEMENTS.includes(m));
  if (high.length === 0) return null;
  return high.some((m) => STOCK_MOVEMENTS.includes(m)) ? 'stock' : 'accounting';
};

/** A module whose every movement is stock or accounting cannot be chosen in the chat. */
const targetImpact = (target: string): 'stock' | 'accounting' | null => {
  if (!isImportTargetKey(target)) return null;
  const movements = IMPORT_TARGET_MOVEMENTS[target];
  return movements.every((m) => IMPORT_VEX_HANDOFF_MOVEMENTS.includes(m)) ? highImpact(movements) : null;
};

function chatOptions(card: ImportDecisionView): ImportDecisionView['options'] {
  if (card.kind === 'duplicate') return card.options.filter((o) => DUPLICATE_CHAT_CHOICES.includes(o.value));
  if (card.kind === 'target') return card.options.filter((o) => !targetImpact(o.value));
  return card.options;
}

const answeredInChat = (card: ImportDecisionView): boolean =>
  card.impact === 'low' && !card.requires_typed_confirmation && CHAT_DECISION_KINDS.includes(card.kind) && chatOptions(card).length > 0;

function cardReason(card: ImportDecisionView, tables: readonly StagingTableView[]): ImportVexHandoffReason {
  if (STOCK_CARDS.includes(card.kind)) return 'stock';
  const table = tables.find((t) => t.table_id === card.table_id);
  const ofTarget = [card.suggested, table?.target].map((t) => (t ? targetImpact(t) : null)).find(Boolean);
  if (ofTarget) return ofTarget;
  if (card.kind === 'movement') return highImpact(card.options.map((o) => o.value).filter(isImportMovementKind)) ?? 'importer_action';
  return ACCOUNTING_CARDS.includes(card.kind) ? 'accounting' : 'importer_action';
}

/** Why this run is finished in the Importer, or `null` when the chat can follow. */
function handoffReasonOf(view: RunView): ImportVexHandoffReason | null {
  if (view.status === 'needs_input') {
    if (view.needs_input_reason === 'ai_consent') return 'ai_consent';
    if (view.needs_input_reason === 'ai_unavailable') return 'ai_unavailable';
    if (view.needs_input_reason === 'approval') return 'stock';
    if (view.needs_input_reason !== 'decisions') return 'importer_action';
  }
  if (view.status !== 'ready' && view.status !== 'needs_input') return null;
  const tables = view.tables.filter(loads);
  const impact = highImpact(tables.flatMap(movementsOf));
  if (impact) return impact;
  if (tables.some((t) => t.extracted_by === 'ai')) return 'ai_review';
  // Its files are not read here (§10.2): only the general link.
  if (tables.some((t) => t.target === 'product_images_zip')) return 'importer_action';
  // TODO(u5-12a): `layout`, `rows` and the counter of the conversation (ImportVexEligibility).
  const card = view.decisions.find((d) => d.status === 'open' && !answeredInChat(d));
  if (card) return cardReason(card, view.tables);
  const outside = view.tables.length > 0 && view.tables.every((t) => t.unsupported_kind || t.deferred_kind);
  return outside ? 'unsupported' : null;
}

function handoffMessage(reason: ImportVexHandoffReason, view: RunView): string {
  const rowsOf = (kind: 'stock' | 'accounting') =>
    view.tables.filter((t) => loads(t) && highImpact(movementsOf(t)) === kind).reduce((n, t) => n + t.counts.total, 0);
  switch (reason) {
    case 'stock': {
      const rows = rowsOf('stock');
      return rows > 0 ? `Incluye inventario de ${count(rows, 'fila', 'filas')}` : 'Incluye inventario';
    }
    case 'accounting': {
      const rows = rowsOf('accounting');
      return rows > 0 ? `Incluye contabilidad: ${count(rows, 'fila', 'filas')}` : 'Incluye contabilidad';
    }
    case 'ai_consent': {
      const pages = view.sources.reduce((n, s) => n + s.pages_unread.length, 0);
      return pages > 0
        ? `Hay ${count(pages, 'página', 'páginas')} por leer con IA: acepta el costo en el Importador`
        : 'Hay contenido por leer con IA: acepta el costo en el Importador';
    }
    case 'ai_unavailable':
      return 'Tu plan no incluye saldo de IA: escríbelo a mano en el Importador';
    case 'ai_review':
      return 'Hay datos leídos con IA: revísalos antes de cargar';
    case 'unsupported':
      return `${DEFERRED_NOTE}. Tu archivo queda guardado en el Importador`;
    default:
      return 'Esto se hace en el Importador, donde ves el costo y lo confirmas tú';
  }
}

function handoffOf(view: RunView, conversationId?: number): ImportVexHandoff | null {
  const reason = handoffReasonOf(view);
  return reason && { reason, message: handoffMessage(reason, view), url: runUrl(view.public_id, conversationId) };
}

/** Rows per module and movement of the tables that load. */
function modulesOf(view: RunView): ImportVexModuleCount[] {
  const out = new Map<string, ImportVexModuleCount>();
  for (const table of view.tables.filter(loads)) {
    const key = `${table.target}|${table.movement ?? ''}`;
    const entry = out.get(key) ?? {
      module: IMPORT_TARGET_LABELS[table.target as ImportTargetKey],
      movement: table.movement,
      create: 0, update: 0, skip: 0, error: 0, excluded: 0, total: 0,
    };
    for (const field of ['create', 'update', 'skip', 'error', 'excluded', 'total'] as const) entry[field] += table.counts[field];
    out.set(key, entry);
  }
  return [...out.values()];
}

function decisionOf(card: ImportDecisionView, tables: readonly StagingTableView[]): ImportVexDecision {
  const index = tables.findIndex((t) => t.table_id === card.table_id);
  const inChat = answeredInChat(card);
  const options = inChat ? chatOptions(card).map(({ value, label }) => ({ value, label })) : [];
  const column = /^\d+/.exec(card.column ?? '')?.[0];
  const repeated = card.kind === 'duplicate' ? card.details?.rows : undefined;
  return {
    id: card.id,
    kind: card.kind,
    impact: card.impact,
    label: DECISION_LABELS[card.kind] ?? (ACCOUNTING_CARDS.includes(card.kind) ? 'Decisión contable' : 'Decisión por responder'),
    table: index >= 0 ? index + 1 : null,
    column: column === undefined ? null : Number(column) + 1,
    rows: typeof repeated === 'number' ? repeated : index >= 0 ? tables[index].counts.total : null,
    in_chat: inChat,
    ...(inChat ? { options } : {}),
    ...(inChat && options.some((o) => o.value === card.suggested) ? { suggested: card.suggested as string } : {}),
  };
}

function statusViewOf(view: RunView, conversationId?: number): ImportVexStatusView {
  const handoff = handoffOf(view, conversationId);
  // Without a plan with AI no figure is shown, not even an old one (D20).
  const consent = view.ai_plan_enabled && handoff?.reason !== 'ai_unavailable' ? view.ai_consent : null;
  return {
    public_id: view.public_id,
    number: view.number,
    // `failed` at this level would read as a failure of the tool itself.
    status: view.status === 'failed' ? 'import_failed' : view.status,
    needs_input_reason: view.needs_input_reason,
    failure_code: view.failure_code,
    revision: view.revision,
    can_confirm: view.can_confirm && !handoff,
    confirm_mode: view.confirm_mode,
    modules: modulesOf(view),
    tables: view.tables.map((t, i) => ({
      table: i + 1,
      module: t.target ? IMPORT_TARGET_LABELS[t.target] : null,
      rows: t.received_rows ?? t.counts.total,
      ...(t.deferred_kind || t.unsupported_kind ? { note: DEFERRED_NOTE } : t.left_out || t.ignored_reason ? { note: 'No se carga' } : {}),
    })),
    decisions: view.decisions.filter((d) => d.status === 'open').map((d) => decisionOf(d, view.tables)),
    result: {
      created: view.counters.created,
      updated: view.counters.updated,
      skipped: view.counters.skipped,
      errors: view.counters.errors,
    },
    ai: {
      plan_enabled: view.ai_plan_enabled,
      tokens_used: view.counters.ai_tokens,
      estimate: consent ? { tokens_with_margin: consent.estimate.tokens_with_margin } : null,
      plan_month_percent: consent?.estimate.plan_month_percent ?? null,
      percent_of_available: consent?.percent_of_available ?? null,
      provider_note: consent?.provider_note ?? null,
    },
    available_actions: [...view.available_actions],
    blocked_by_permission: [...new Set(view.missing_permissions.map((m) => IMPORT_TARGET_LABELS[m.target]))],
    requires_importer: handoff !== null,
    handoff,
    url: runUrl(view.public_id, conversationId),
  };
}

// ─── Answers ────────────────────────────────────────────────────────────────

const refusal = (target: string, message: string, errorCode?: string): ToolPreview => ({
  status: 'error',
  target,
  changes: [],
  message,
  domain: TOOL_DOMAIN,
  ...(errorCode ? { errorCode } : {}),
});

export const toImporter = (target: string, handoff: ImportVexHandoff): ToolPreview =>
  refusal(target, `${handoff.message}. Ábrelo en el Importador: ${handoff.url}`, 'requires_importer');

const fail = (error: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ error, error_code: 'IMPORT_NOT_APPLIED', next_step: 'Explícalo tal cual y espera a la persona; no lo reintentes a ciegas.', ...extra });

export const failToImporter = (handoff: ImportVexHandoff): string =>
  fail(handoff.message, {
    error_code: 'REQUIRES_IMPORTER',
    requires_importer: true,
    handoff,
    next_step: 'Muestra el motivo y el enlace del Importador tal como llega en handoff.url.',
  });

const statusOf = (error: unknown): number | null => (error instanceof VendixHttpException ? error.getStatus() : null);

/** Waits without outliving the turn: an aborted signal ends the wait. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

// ─── import_start ───────────────────────────────────────────────────────────

interface StartPlan {
  attachmentIds: string[];
  fileNames: string[];
  text?: string;
  context?: ImportRunContext;
}

type Checked<T> = { ok: true; value: T } | { ok: false; message: string; handoff?: ImportVexHandoff };
const no = (message: string): Checked<never> => ({ ok: false, message });

/** Everything that can be refused before a run exists. A foreign attachment throws its 404. */
async function planStart(deps: ImportToolDeps, args: Record<string, unknown>): Promise<Checked<StartPlan>> {
  const ids = [...new Set((Array.isArray(args.attachment_ids) ? args.attachment_ids : []).map((id) => String(id).trim()))];
  const text = cleanString(args.text);
  if (ids.length === 0 && !text) return no('Adjunta al menos un archivo o pega el texto que quieres importar.');
  // Counted as it arrived: trimming must not make room for more.
  if (typeof args.text === 'string' && args.text.length > IMPORT_LIMITS.freeTextMaxChars) {
    return no(`El texto pasa de ${IMPORT_LIMITS.freeTextMaxChars.toLocaleString('es-CO')} caracteres. Súbelo como archivo o divídelo.`);
  }
  if (ids.length + (text ? 1 : 0) > IMPORT_LIMITS.maxFilesPerRun) {
    return no(`Una importación admite hasta ${IMPORT_LIMITS.maxFilesPerRun} archivos.`);
  }

  const module = cleanString(args.context);
  const movement = cleanString(args.movement);
  if (movement && !module) return no('Para decir qué hacer con los datos, di también a qué módulo van.');
  if (module) {
    if (!isImportTargetKey(module)) return no('Ese módulo no existe en el Importador.');
    if (isImportDeferredKind(module)) return no(`${IMPORT_TARGET_LABELS[module]}: aún no se importa aquí.`);
    if (module === 'product_images_zip') {
      const message = 'Las imágenes de productos se suben en el Importador';
      return { ok: false, message, handoff: { reason: 'importer_action', message, url: newRunUrl(module) } };
    }
  }
  if (movement) {
    if (!isImportMovementKind(movement) || !IMPORT_TARGET_MOVEMENTS[module as ImportTargetKey].includes(movement)) {
      return no('Ese módulo no admite esa acción.');
    }
    try {
      assertImportMovementOn(movement);
    } catch (error) {
      return no(describeError(error).message);
    }
  }

  const fileNames: string[] = [];
  for (const id of ids) {
    const row = await findAttachment(deps, id);
    const name = shownFileName(row.original_name);
    const refused = declaredFormatRefusal(row.original_name, row.mime_type);
    if (refused) return no(`${name}: ${refused.message}`);
    fileNames.push(name);
  }
  if (text) {
    try {
      assertFileFormat(Buffer.from(text, 'utf8'), PASTED_FILE_NAME, 'text/plain');
    } catch (error) {
      return no(describeError(error).message);
    }
  }
  return {
    ok: true,
    value: {
      attachmentIds: ids,
      fileNames,
      ...(text ? { text } : {}),
      ...(module ? { context: { module: module as ImportTargetKey, ...(movement ? { movement: movement as MovementKind } : {}) } } : {}),
    },
  };
}

/** Another store's, another person's or a missing attachment is the same 404, before any run exists. */
async function findAttachment(deps: ImportToolDeps, handle: string) {
  const id = Number(ATTACHMENT_HANDLE.exec(handle)?.[1] ?? NaN);
  const row = await (Number.isSafeInteger(id) && id > 0 ? deps.attachments.findAttachmentForAgent(id) : Promise.resolve(null)).catch(
    (error: unknown) => {
      // The chat reports an attachment out of reach as a failed tool (a 500).
      if (error instanceof VendixHttpException && error.errorCode === ErrorCodes.AI_AGENT_003.code) return null;
      throw error;
    },
  );
  if (!row) throw new VendixHttpException(ErrorCodes.IMPORT_ATTACHMENT_NOT_FOUND);
  return row;
}

async function previewStart(deps: ImportToolDeps, args: Record<string, unknown>): Promise<ToolPreview> {
  const target = 'Analizar una importación';
  const plan = await planStart(deps, args);
  if (plan.ok === false) return plan.handoff ? toImporter(target, plan.handoff) : refusal(target, plan.message);
  const { fileNames, text, context } = plan.value;
  // Only whether the plan has AI: any figure of the balance would change the hash.
  const { ai_plan_enabled } = await deps.plan.forStore(deps.access.context().store_id);
  const what = [
    ...(fileNames.length ? [`${count(fileNames.length, 'archivo', 'archivos')} (${fileNames.join(', ')})`] : []),
    ...(text ? ['el texto que pegaste'] : []),
  ].join(' y ');
  return {
    status: 'ok',
    target,
    label: `Analizar ${what}`,
    domain: TOOL_DOMAIN,
    changes: [
      ...fileNames.map((name, i) => ({ field: `file_${i + 1}`, label: `Archivo ${i + 1}`, from: null, to: name })),
      ...(text ? [{ field: 'text', label: 'Texto pegado', from: null, to: count(text.length, 'carácter', 'caracteres') }] : []),
      ...(context ? [{ field: 'context', label: 'Módulo', from: null, to: IMPORT_TARGET_LABELS[context.module] }] : []),
      { field: 'ai_read', label: 'Lectura con IA', from: null, to: 'No se lee con IA todavía' },
    ],
    message: `Voy a analizar ${what}. ${
      ai_plan_enabled
        ? 'Reconocer las tablas puede usar una parte pequeña de tu saldo de IA; no se leen'
        : 'Sin IA: clasificarás tú. No se leen'
    } PDF escaneados ni fotos con IA todavía. Nada se carga sin que lo confirmes.`,
  };
}

async function runStart(deps: ImportToolDeps, args: Record<string, unknown>, context: ToolExecutionContext): Promise<string> {
  const plan = await planStart(deps, args);
  if (plan.ok === false) return plan.handoff ? failToImporter(plan.handoff) : fail(plan.message);
  const { attachmentIds, text, context: module } = plan.value;
  let publicId: string | null = null;
  try {
    // Its files arrive next: the analysis is asked for once they are stored.
    const run = await deps.runs.create({ origin: 'vex', context: module });
    publicId = run.public_id;
    for (const attachment_id of attachmentIds) await deps.lifecycle.attachVex(publicId, { attachment_id });
    if (text) {
      await deps.lifecycle.uploadSmall(
        publicId,
        // As the person wrote it: it holds the records. It is masked, like any
        // free text, when a sample of it goes to the classifier (§3.4).
        { buffer: Buffer.from(text, 'utf8'), mimetype: 'text/plain', originalname: PASTED_FILE_NAME },
        {},
      );
    }
    await deps.lifecycle.analyze(publicId, { revision: run.revision });
  } catch (error) {
    // Half an import is worth nothing: nobody has seen it yet.
    if (publicId) await deps.runs.cancel(publicId).catch(() => undefined);
    if (statusOf(error) === 404) throw error;
    const { code, message } = describeError(error);
    return fail(statusOf(error) === null ? 'No pudimos empezar la importación. Intenta de nuevo.' : message, code ? { error_code: code } : {});
  }
  return waitForAnalysis(deps, publicId, context);
}

/** The run exists from here on: a failure to read it back is «analyzing», never an error. */
async function waitForAnalysis(deps: ImportToolDeps, publicId: string, context: ToolExecutionContext): Promise<string> {
  const until = Date.now() + IMPORT_VEX_START_WAIT_MS;
  try {
    while (Date.now() < until && !context.signal?.aborted) {
      const run = await deps.access.visible(publicId);
      if (run.status !== 'uploaded' && run.status !== 'analyzing') {
        const view = statusViewOf(await deps.view.view(run), context.conversation_id);
        return JSON.stringify({ ...view, next_step: nextStepOf(view) });
      }
      await pause(Math.min(POLL_MS, until - Date.now()), context.signal);
    }
  } catch {
    // Answered below: `import_status` reads it again.
  }
  return JSON.stringify({
    public_id: publicId,
    status: 'analyzing',
    url: runUrl(publicId, context.conversation_id),
    next_step: 'El análisis sigue en curso. Muestra el enlace y consulta import_status con este public_id; no vuelvas a llamar a import_start.',
  });
}

function nextStepOf(view: ImportVexStatusView): string {
  if (view.handoff) return 'Muestra el motivo y el enlace del Importador (handoff.url). No ofrezcas leer con IA ni confirmar en el chat.';
  if (view.status === 'uploaded' || view.status === 'analyzing') return 'Sigue en análisis: vuelve a consultar import_status más tarde.';
  if (view.status === 'queued' || view.status === 'applying') return 'La carga está en curso: consulta import_status para el resultado.';
  if (view.status === 'import_failed') return 'El análisis o la carga falló: dilo y ofrece subir el archivo de nuevo.';
  if (view.blocked_by_permission.length > 0) return 'Falta permiso para cargar esos módulos: dilo y no ofrezcas confirmar.';
  if (view.decisions.some((d) => d.in_chat)) return 'Pregunta las decisiones pendientes y respóndelas con import_resolve.';
  if (view.can_confirm) return 'Resume los conteos por módulo y propone import_confirm con esta revision.';
  return 'Resume el estado con los conteos y espera a la persona.';
}

// ─── import_resolve ─────────────────────────────────────────────────────────

interface Answer {
  id: string;
  value: string;
  card: ImportDecisionView;
}

async function planResolve(
  deps: ImportToolDeps,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<Checked<{ view: RunView; answers: Answer[] }>> {
  const asked = Array.isArray(args.decisions) ? (args.decisions as Record<string, unknown>[]) : [];
  if (asked.length === 0) return no('Di qué decisiones quieres resolver.');
  if (asked.length > MAX_DECISIONS_PER_CALL) return no(`Resuelve hasta ${MAX_DECISIONS_PER_CALL} decisiones a la vez.`);
  const view = await deps.view.view(await deps.access.authored(String(args.public_id ?? '')));
  const answers: Answer[] = [];
  for (const item of asked) {
    const id = String(item?.decision_id ?? '');
    const value = String(item?.value ?? '');
    const card = view.decisions.find((d) => d.id === id && d.status === 'open');
    if (!card) return no('Una de esas decisiones ya no está pendiente. Consulta import_status y vuelve a preguntar.');
    if (answers.some((a) => a.id === id)) return no('Una decisión viene repetida: responde cada una una sola vez.');
    const elsewhere = answeredInChat(card) ? targetImpactOfAnswer(card, value) : cardReason(card, view.tables);
    if (elsewhere) {
      const handoff = { reason: elsewhere, message: handoffMessage(elsewhere, view), url: runUrl(view.public_id, context.conversation_id) };
      return { ok: false, message: handoff.message, handoff };
    }
    if (!chatOptions(card).some((o) => o.value === value)) {
      if (card.options.some((o) => o.value === value)) {
        const message = handoffMessage('importer_action', view);
        return { ok: false, message, handoff: { reason: 'importer_action', message, url: runUrl(view.public_id, context.conversation_id) } };
      }
      return no('Esa opción no está en la decisión. Usa una de las que devuelve import_status.');
    }
    answers.push({ id, value, card });
  }
  return { ok: true, value: { view, answers } };
}

const targetImpactOfAnswer = (card: ImportDecisionView, value: string) => (card.kind === 'target' ? targetImpact(value) : null);

async function previewResolve(deps: ImportToolDeps, args: Record<string, unknown>, context: ToolExecutionContext): Promise<ToolPreview> {
  const target = 'Decisiones de la importación';
  const plan = await planResolve(deps, args, context);
  if (plan.ok === false) return plan.handoff ? toImporter(target, plan.handoff) : refusal(target, plan.message);
  const { view, answers } = plan.value;
  const labelOf = (card: ImportDecisionView, value: string | null | undefined) =>
    card.options.find((o) => o.value === value)?.label ?? null;
  return {
    status: 'ok',
    target: `Importación #${view.number}`,
    label: `Resolver ${count(answers.length, 'decisión', 'decisiones')} de la importación #${view.number}`,
    domain: TOOL_DOMAIN,
    changes: answers.map(({ id, value, card }) => {
      const seen = decisionOf(card, view.tables);
      const where = [seen.table && `tabla ${seen.table}`, seen.column && `columna ${seen.column}`].filter(Boolean).join(', ');
      return { field: `decision_${id}`, label: where ? `${seen.label} (${where})` : seen.label, from: null, to: labelOf(card, value) };
    }),
    message: 'Solo cambia la vista previa de la importación: todavía no se carga nada.',
  };
}

async function runResolve(deps: ImportToolDeps, args: Record<string, unknown>, context: ToolExecutionContext): Promise<string> {
  const plan = await planResolve(deps, args, context);
  if (plan.ok === false) return plan.handoff ? failToImporter(plan.handoff) : fail(plan.message);
  const { view, answers } = plan.value;
  let revision = view.revision;
  let resolved = 0;
  let stopped: string | null = null;
  for (const { id, value } of answers) {
    try {
      // Each answer moves the revision and may close or reopen the next card.
      ({ revision } = await deps.staging.decide(view.public_id, BigInt(id), { revision, value }));
      resolved++;
    } catch (error) {
      if (resolved === 0) {
        if (statusOf(error) !== null) throw error;
        return fail('No pudimos guardar la respuesta. Intenta de nuevo.');
      }
      stopped = statusOf(error) === null ? 'No pudimos guardar las demás respuestas.' : describeError(error).message;
      break;
    }
  }
  const status = statusViewOf(await deps.view.view(await deps.access.authored(view.public_id)), context.conversation_id);
  return JSON.stringify({
    ...status,
    resolved,
    pending_answers: answers.length - resolved,
    ...(stopped ? { stopped_because: stopped } : {}),
    next_step: nextStepOf(status),
  });
}

// ─── import_confirm ─────────────────────────────────────────────────────────

async function planConfirm(
  deps: ImportToolDeps,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<Checked<RunView>> {
  const view = await deps.view.view(await deps.access.authored(String(args.public_id ?? '')));
  if (view.revision !== args.revision) {
    throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: view.revision });
  }
  const handoff = handoffOf(view, context.conversation_id);
  if (handoff) return { ok: false, message: handoff.message, handoff };
  // TODO(u5-12a): ImportVexEligibility.evaluate(run, conversation) goes here (500 rows and D7 counter).
  if (view.status !== 'ready') return no('La importación todavía no está lista para cargar. Consulta import_status.');
  if (view.missing_permissions.length > 0) return no(view.missing_permissions[0].message);
  if (!view.can_confirm) return no('Faltan decisiones o datos por corregir antes de cargar. Consulta import_status.');
  return { ok: true, value: view };
}

const MOVEMENT_LABELS: Partial<Record<MovementKind, string>> = {
  create: 'crear',
  update: 'actualizar',
  upsert: 'crear o actualizar',
  price_update: 'cambiar precios',
};

async function previewConfirm(deps: ImportToolDeps, args: Record<string, unknown>, context: ToolExecutionContext): Promise<ToolPreview> {
  const target = 'Cargar la importación';
  const plan = await planConfirm(deps, args, context);
  if (plan.ok === false) return plan.handoff ? toImporter(target, plan.handoff) : refusal(target, plan.message);
  const view = plan.value;
  const modules = modulesOf(view);
  const loaded = modules.reduce((n, m) => n + m.create + m.update, 0);
  const saveOnly = view.confirm_mode === 'save_only';
  const changes: ToolPreview['changes'] = modules.map((m, i) => ({
    field: `module_${i + 1}`,
    label: m.movement && MOVEMENT_LABELS[m.movement] ? `${m.module} (${MOVEMENT_LABELS[m.movement]})` : m.module,
    from: null,
    to:
      [
        ...(m.create ? [`${count(m.create, 'nuevo', 'nuevos')}`] : []),
        ...(m.update ? [`${m.update.toLocaleString('es-CO')} por actualizar`] : []),
        ...(m.skip ? [`${m.skip.toLocaleString('es-CO')} sin cargar`] : []),
        ...(m.error ? [`${m.error.toLocaleString('es-CO')} con error`] : []),
        ...(m.excluded ? [`${count(m.excluded, 'excluido', 'excluidos')}`] : []),
      ].join(' · ') || 'Nada por cargar',
  }));
  // Stable values only: what was spent up to this revision, never the balance.
  const estimate = view.ai_plan_enabled ? view.ai_consent?.estimate : undefined;
  changes.push({
    field: 'ai_used',
    label: 'IA usada',
    from: null,
    to: view.counters.ai_tokens > 0 ? count(view.counters.ai_tokens, 'token', 'tokens') : 'Ninguna',
  });
  if (estimate) {
    const percent = estimate.plan_month_percent === null ? '' : ` (${estimate.plan_month_percent.toLocaleString('es-CO')} % de tu mes)`;
    changes.push({ field: 'ai_estimate', label: 'IA estimada', from: null, to: `${count(estimate.tokens_with_margin, 'token', 'tokens')}${percent}` });
  }
  const undo = !saveOnly && IMPORT_ENABLED_SCOPE.undo;
  if (undo) {
    const tz = await resolveStoreTimezoneOrDefault(deps.prisma, deps.access.context().store_id);
    changes.push({ field: 'undo_until', label: 'Puedes deshacer hasta el', from: null, to: formatStoreDate(importUndoUntil(new Date()), tz) });
  }
  return {
    status: 'ok',
    target: `Importación #${view.number}`,
    label: saveOnly
      ? `Guardar el archivo de la importación #${view.number}`
      : `Cargar ${count(loaded, 'registro', 'registros')} de la importación #${view.number}`,
    domain: TOOL_DOMAIN,
    changes,
    message: saveOnly
      ? 'No hay nada nuevo por cargar: solo se guarda el archivo.'
      : undo
        ? `Puedes deshacer durante ${UNDO_WINDOW_DAYS} días, salvo lo que ya tenga movimientos posteriores.`
        : 'Revisa los conteos antes de confirmar.',
  };
}

async function runConfirm(deps: ImportToolDeps, args: Record<string, unknown>, context: ToolExecutionContext): Promise<string> {
  const plan = await planConfirm(deps, args, context);
  if (plan.ok === false) return plan.handoff ? failToImporter(plan.handoff) : fail(plan.message);
  const view = plan.value;
  // Never `ai_review_ack`: what the AI read is reviewed by a person in the Importer (D13).
  const done = await deps.lifecycle.confirm(view.public_id, { revision: view.revision });
  return JSON.stringify({
    public_id: view.public_id,
    number: view.number,
    status: done.status,
    confirmed_revision: done.confirmed_revision,
    url: runUrl(view.public_id, context.conversation_id),
    next_step: 'La carga quedó en cola: consulta import_status hasta que termine y di cuántos registros se crearon. No digas que ya terminó.',
  });
}

// ─── Declarations ───────────────────────────────────────────────────────────

const PUBLIC_ID = { type: 'string', description: 'Identificador de la importación (public_id) que devolvió import_start.' };

export function createImportTools(deps: ImportToolDeps): RegisteredTool[] {
  const gate = { requiredPermissions: [IMPORT_PERMISSIONS.use], permissionCheck: mayUse };
  return [
    {
      name: 'import_start',
      version: '1',
      domain: TOOL_DOMAIN,
      ...gate,
      requiresConfirmation: true,
      description:
        'Crea una importación con adjuntos del chat (Excel, CSV, PDF, fotos) o un texto pegado y la analiza SIN leer con IA escaneados ni fotos. Úsala para «importa este archivo» o «pasa mis clientes a Vendix». No la uses para cargar (import_confirm) ni para ver cómo va (import_status). Requiere el attachment_id directo, sin read_attachment antes, o el texto. No carga nada. Devuelve conteos por módulo, decisiones pendientes o el enlace al Importador (requires_importer); con status "analyzing", sigue con import_status.',
      discovery: {
        synonyms: ['importar archivo', 'subir excel', 'cargar listado de clientes', 'importar productos', 'pasar mis datos a vendix', 'analizar archivo para cargar'],
      },
      parameters: {
        type: 'object',
        properties: {
          attachment_ids: {
            type: 'array',
            items: { type: 'string' },
            description: `Identificadores de los adjuntos del chat (ej. "att_42"), hasta ${IMPORT_LIMITS.maxFilesPerRun}.`,
          },
          text: {
            type: 'string',
            description: `Texto o tabla que la persona pegó, tal cual, hasta ${IMPORT_LIMITS.freeTextMaxChars} caracteres.`,
          },
          context: {
            type: 'string',
            enum: [...IMPORT_TARGET_KEYS],
            description: 'Módulo al que van los datos, solo si la persona lo dijo.',
          },
          movement: {
            type: 'string',
            enum: [...IMPORT_MOVEMENT_KINDS],
            description: 'Qué hacer con los datos, solo si la persona lo dijo. Necesita context.',
          },
        },
        required: [],
      },
      preview: (args) => previewStart(deps, args),
      handler: (args, context) => runStart(deps, args, context),
    },
    {
      name: 'import_status',
      version: '1',
      domain: TOOL_DOMAIN,
      ...gate,
      readOnly: true,
      description:
        'Consulta una importación: etapa, conteos por módulo, decisiones pendientes, costo de IA y resultado de la carga. Úsala para «cómo va la importación» o «ya terminó de cargar». No la uses para responder decisiones (import_resolve) ni para cargar (import_confirm). Requiere el public_id de import_start. Devuelve esa vista, nunca el contenido del archivo; si requires_importer es true, muestra handoff.message y handoff.url.',
      discovery: { synonyms: ['estado de la importación', 'cómo va la carga', 'terminó de importar', 'resultado de la importación'] },
      parameters: { type: 'object', properties: { public_id: PUBLIC_ID }, required: ['public_id'] },
      handler: async (args, context) => {
        const view = statusViewOf(await deps.view.view(await deps.access.visible(String(args.public_id ?? ''))), context.conversation_id);
        return JSON.stringify({ ...view, next_step: nextStepOf(view) });
      },
    },
    {
      name: 'import_resolve',
      version: '1',
      domain: TOOL_DOMAIN,
      ...gate,
      requiresConfirmation: true,
      description:
        'Responde decisiones pendientes de bajo impacto de una importación (módulo de una tabla, columna, filas repetidas, cambios de precio). Úsala cuando la persona elige una opción. No la uses para las de inventario o contabilidad: van en el Importador. Requiere los id y las opciones que devolvió import_status. No carga nada. Devuelve el estado actualizado y cuántas respuestas quedaron aplicadas.',
      discovery: { synonyms: ['resolver decisiones de la importación', 'elegir módulo de la tabla', 'filas repetidas del archivo'] },
      parameters: {
        type: 'object',
        properties: {
          public_id: PUBLIC_ID,
          decisions: {
            type: 'array',
            description: 'Respuestas de la persona, una por decisión.',
            items: {
              type: 'object',
              properties: {
                decision_id: { type: 'string', description: 'id de la decisión en import_status.' },
                value: { type: 'string', description: 'value de la opción elegida.' },
              },
              required: ['decision_id', 'value'],
            },
          },
        },
        required: ['public_id', 'decisions'],
      },
      preview: (args, context) => previewResolve(deps, args, context),
      handler: (args, context) => runResolve(deps, args, context),
    },
    {
      name: 'import_confirm',
      version: '1',
      domain: TOOL_DOMAIN,
      ...gate,
      requiresConfirmation: true,
      description:
        'Carga en la tienda una importación ya analizada; el resumen de la tarjeta lo arma el servidor. Úsala cuando la persona aprueba cargar. No la uses para inventario, contabilidad ni datos leídos con IA: esos llevan al Importador. Requiere la revision de la última respuesta de import_status; si cambió, vuelve a resumir. Devuelve la carga en cola y el enlace; sigue con import_status.',
      discovery: { synonyms: ['confirmar importación', 'cargar los datos importados', 'aplicar la importación'] },
      parameters: {
        type: 'object',
        properties: {
          public_id: PUBLIC_ID,
          revision: { type: 'integer', description: 'revision que devolvió import_status.' },
        },
        required: ['public_id', 'revision'],
      },
      preview: (args, context) => previewConfirm(deps, args, context),
      handler: (args, context) => runConfirm(deps, args, context),
    },
  ];
}
