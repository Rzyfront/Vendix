import { RequestContextService } from '@common/context/request-context.service';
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
import type { StagingTableView } from '../../../domains/store/imports/staging/import-run-view.service';
import type { StagingRunRecord } from '../../../domains/store/imports/staging/staging.types';
import { buildImportHandoffUrl, importHandoffFrom } from '../../../domains/store/imports/vex/import-handoff-url';
import type { ImportVexEligibility } from '../../../domains/store/imports/vex/import-vex-eligibility';
import {
  ACCOUNTING_CARDS,
  answerHandoffReason,
  answeredInChat,
  chatOptions,
  handoffMessageOf,
  importTableLoads,
  importTableNote,
  importVexCount as count,
  importVexEnabled,
  type ImportVexHandoffReason,
  type ImportVexRunView as RunView,
} from '../../../domains/store/imports/vex/import-vex-rules';
import type { ImportStagingService } from '../../../domains/store/imports/staging/import-staging.service';
import type { VexiAttachmentsService } from '../../../domains/store/vexi/vexi-attachments.service';
import { APPROVED_STATE_ARG, RegisteredTool, type ToolExecutionContext, type ToolPreview } from '../interfaces/tool.interface';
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
  lifecycle: Pick<ImportRunLifecycleService, 'attachVex' | 'uploadSmall' | 'analyze'>;
  staging: Pick<ImportStagingService, 'decide'>;
  /** The same rule the server applies when the load is confirmed (D7). */
  eligibility: Pick<ImportVexEligibility, 'evaluate' | 'confirm'>;
  access: Pick<ImportRunAccessService, 'visible' | 'authored' | 'context'>;
  plan: Pick<ImportPlanCapabilitiesService, 'forStore'>;
  attachments: Pick<VexiAttachmentsService, 'findAttachmentForAgent'>;
  prisma: Parameters<typeof resolveStoreTimezoneOrDefault>[0];
}

export type { ImportVexHandoffReason };

export interface ImportVexHandoff {
  reason: ImportVexHandoffReason;
  message: string;
  /** Built here; the model only copies it. Absent when the person may not open the Importer. */
  url?: string;
  /** File of the chat the person asked to load: it is analyzed with `import_start`. */
  attachment_id?: string;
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
  /** Files the store already loaded: told before confirming, it blocks nothing. */
  already_loaded: ImportVexRepeatedFile[];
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
export const PASTED_FILE_NAME = 'pegado.txt';
const POLL_MS = 1_000;
const ATTACHMENT_HANDLE = /^(?:att_)?(\d{1,15})$/;
const MAX_DECISIONS_PER_CALL = 50;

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

/** Until O5 the tools are registered — the playbook needs them at boot — but nobody is offered them. */
export { importVexEnabled };

/** Gate of every tool of the importer. */
export const mayUseImporter = (held: readonly string[]): boolean => importVexEnabled() && held.includes(IMPORT_PERMISSIONS.use);

/** Same source as the gate of the registry: permissions, or the roles when that list came empty. */
export function mayOpenImporter(): boolean {
  const context = RequestContextService.getContext();
  const held = context?.permissions?.length ? context.permissions : (context?.roles ?? []);
  return context?.is_super_admin === true || held.includes(IMPORT_PERMISSIONS.use);
}

const NO_IMPORTER_ACCESS = 'No tienes acceso al Importador: pide a un administrador de tu tienda que te lo dé';

/**
 * Handoff to a new import, for the tools that anyone may hold without
 * `store:imports:use`: a link they cannot open is no answer.
 */
export const newImportHandoff = (
  reason: ImportVexHandoffReason,
  message: string,
  target: ImportTargetKey | undefined,
  context: ToolExecutionContext,
): ImportVexHandoff => withImporterUrl(reason, message, () => newRunUrl(target, context));

/** The same, to an import that already exists. */
export const runHandoff = (
  reason: ImportVexHandoffReason,
  message: string,
  publicId: string,
  context: ToolExecutionContext,
): ImportVexHandoff => withImporterUrl(reason, message, () => importRunUrl(publicId, context));

export const withImporterUrl = (reason: ImportVexHandoffReason, message: string, url: () => string | undefined): ImportVexHandoff => {
  if (!mayOpenImporter()) return { reason, message: `${message}. ${NO_IMPORTER_ACCESS}` };
  const link = url();
  return link ? { reason, message, url: link } : { reason, message };
};

/** Agent and conversation of a link, from the server's context: never from the model. */
const cameFrom = (context: Pick<ToolExecutionContext, 'agent_key' | 'conversation_id'>) => ({
  from: importHandoffFrom(context.agent_key),
  conversation_id: context.conversation_id,
});

export const importRunUrl = (publicId: string, context: ToolExecutionContext): string =>
  buildImportHandoffUrl({ public_id: publicId, ...cameFrom(context) });

/** Link to a new import; the module goes only when it is a registered one. */
export const newRunUrl = (target: ImportTargetKey | undefined, context: ToolExecutionContext): string =>
  buildImportHandoffUrl({ context: target, ...cameFrom(context) });

const noteOf = (table: StagingTableView): { note?: string } => {
  const note = importTableNote(table);
  return note ? { note } : {};
};

/** Rows per module and movement of the tables that load. */
function modulesOf(view: RunView): ImportVexModuleCount[] {
  const out = new Map<string, ImportVexModuleCount>();
  for (const table of view.tables.filter(importTableLoads)) {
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

/** The run as Vex sees it, with the rule of the chat already applied. */
async function readRun(deps: ImportToolDeps, run: StagingRunRecord, context: ToolExecutionContext) {
  const verdict = await deps.eligibility.evaluate(run, context.conversation_id);
  const url = importRunUrl(verdict.view.public_id, context);
  return { view: verdict.view, url, handoff: verdict.handoff && { ...verdict.handoff, url } };
}

/** A file that was already loaded: a notice, it blocks nothing (u5-10). */
export interface ImportVexRepeatedFile {
  /** Position of the file in the import, from 1. Its name stays out. */
  file: number;
  loaded_on: string;
  /** Only when the person can open that import. */
  import_number?: number;
  message: string;
}

async function repeatedFilesOf(deps: ImportToolDeps, view: RunView): Promise<ImportVexRepeatedFile[]> {
  const repeated = view.sources.flatMap((s, i) => (s.duplicate_of ? [{ file: i + 1, ...s.duplicate_of }] : []));
  if (repeated.length === 0) return [];
  const tz = await resolveStoreTimezoneOrDefault(deps.prisma, deps.access.context().store_id);
  return Promise.all(
    repeated.map(async ({ file, loaded_at, run_public_id }) => {
      const number = run_public_id
        ? await deps.access.visible(run_public_id).then((previous) => previous.number, () => undefined)
        : undefined;
      const loaded_on = formatStoreDate(new Date(loaded_at), tz);
      const where = number === undefined ? '' : ` en la importación #${number}`;
      return {
        file,
        loaded_on,
        ...(number === undefined ? {} : { import_number: number }),
        message: `${view.sources.length > 1 ? `El archivo ${file}` : 'Este archivo'} ya se cargó el ${loaded_on}${where}`,
      };
    }),
  );
}

async function readStatus(deps: ImportToolDeps, run: StagingRunRecord, context: ToolExecutionContext): Promise<ImportVexStatusView> {
  const { view, url, handoff } = await readRun(deps, run, context);
  return statusViewOf(view, url, handoff, await repeatedFilesOf(deps, view));
}

function statusViewOf(
  view: RunView,
  url: string,
  handoff: ImportVexHandoff | null,
  already_loaded: ImportVexRepeatedFile[],
): ImportVexStatusView {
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
      ...noteOf(t),
    })),
    already_loaded,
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
    url,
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

/** The file is already in the chat: `import_start` analyzes it, nobody uploads it again (§10.4). */
const startWith = ({ attachment_id, url, reason }: ImportVexHandoff): string =>
  attachment_id && url && reason !== 'unsupported'
    ? ` Para analizarlo desde el chat, llama a import_start con attachment_ids ${JSON.stringify([attachment_id])}.`
    : '';

/** Vex paints the block; who does not have it (Vexi) writes the link of the server in the message (SP17). */
const SHOW_HANDOFF =
  'Muestra el motivo y el enlace del Importador: con vex_render_import_handoff si la tienes; si no, copia handoff.url tal como llega.';

export const toImporter = (target: string, handoff: ImportVexHandoff): ToolPreview =>
  refusal(
    target,
    handoff.url ? `${handoff.message}.${startWith(handoff)} Ábrelo en el Importador: ${handoff.url}` : `${handoff.message}.`,
    'requires_importer',
  );

const fail = (error: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ error, error_code: 'IMPORT_NOT_APPLIED', next_step: 'Explícalo tal cual y espera a la persona; no lo reintentes a ciegas.', ...extra });

export const failToImporter = (handoff: ImportVexHandoff, extra: Record<string, unknown> = {}): string =>
  fail(handoff.message, {
    ...extra,
    error_code: 'REQUIRES_IMPORTER',
    requires_importer: true,
    handoff,
    next_step: handoff.url
      ? `${SHOW_HANDOFF}${startWith(handoff)}`
      : 'Dilo tal cual, sin enlace, y no intentes cargarlo por otra vía.',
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
async function planStart(deps: ImportToolDeps, args: Record<string, unknown>, context: ToolExecutionContext): Promise<Checked<StartPlan>> {
  const ids = [...new Set((Array.isArray(args.attachment_ids) ? args.attachment_ids : []).map(attachmentHandle))];
  // Trimmed only to know if there is anything: a table whose first cell is
  // empty starts with its separator, and without it every column shifts.
  const text = typeof args.text === 'string' && args.text.trim() ? args.text : undefined;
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
      return { ok: false, message, handoff: { reason: 'importer_action', message, url: newRunUrl(module, context) } };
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

/** `att_1` and `1` are the same attachment. */
const attachmentHandle = (handle: unknown): string => {
  const text = String(handle).trim();
  const id = ATTACHMENT_HANDLE.exec(text)?.[1];
  return id === undefined ? text : `att_${Number(id)}`;
};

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

async function previewStart(deps: ImportToolDeps, args: Record<string, unknown>, turn: ToolExecutionContext): Promise<ToolPreview> {
  const target = 'Analizar una importación';
  const plan = await planStart(deps, args, turn);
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
  const plan = await planStart(deps, args, context);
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
        const view = await readStatus(deps, run, context);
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
    url: importRunUrl(publicId, context),
    next_step: 'El análisis sigue en curso. Muestra el enlace y consulta import_status con este public_id; no vuelvas a llamar a import_start.',
  });
}

function nextStepOf(view: ImportVexStatusView): string {
  if (view.handoff) return `${SHOW_HANDOFF} No ofrezcas leer con IA ni confirmar en el chat.`;
  if (view.status === 'uploaded' || view.status === 'analyzing') return 'Sigue en análisis: vuelve a consultar import_status más tarde.';
  if (view.status === 'queued' || view.status === 'applying') return 'La carga está en curso: consulta import_status para el resultado.';
  if (view.status === 'import_failed') return 'El análisis o la carga falló: dilo y ofrece subir el archivo de nuevo.';
  if (view.blocked_by_permission.length > 0) return 'Falta permiso para cargar esos módulos: dilo y no ofrezcas confirmar.';
  if (view.decisions.some((d) => d.in_chat)) return 'Pregunta las decisiones pendientes y respóndelas con import_resolve.';
  if (view.can_confirm && view.already_loaded.length > 0) {
    return 'Di primero que el archivo ya se había cargado (already_loaded[].message), resume los conteos por módulo y propone import_confirm con esta revision solo si la persona quiere cargarlo otra vez.';
  }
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
  const { view, url } = await readRun(deps, await deps.access.authored(String(args.public_id ?? '')), context);
  const answers: Answer[] = [];
  for (const item of asked) {
    const id = String(item?.decision_id ?? '');
    const value = String(item?.value ?? '');
    const card = view.decisions.find((d) => d.id === id && d.status === 'open');
    if (!card) return no('Una de esas decisiones ya no está pendiente. Consulta import_status y vuelve a preguntar.');
    if (answers.some((a) => a.id === id)) return no('Una decisión viene repetida: responde cada una una sola vez.');
    const reason = answerHandoffReason(card, value, view.tables);
    if (reason) {
      const message = handoffMessageOf(reason, { view });
      return { ok: false, message, handoff: { reason, message, url } };
    }
    if (!chatOptions(card).some((o) => o.value === value)) {
      return no('Esa opción no está en la decisión. Usa una de las que devuelve import_status.');
    }
    answers.push({ id, value, card });
  }
  return { ok: true, value: { view, answers } };
}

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
  const status = await readStatus(deps, await deps.access.authored(view.public_id), context);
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
): Promise<Checked<{ view: RunView; repeated: ImportVexRepeatedFile[] }>> {
  const { view, handoff } = await readRun(deps, await deps.access.authored(String(args.public_id ?? '')), context);
  if (view.revision !== args.revision) {
    throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT, undefined, { revision: view.revision });
  }
  if (handoff) return { ok: false, message: handoff.message, handoff };
  if (view.status !== 'ready') return no('La importación todavía no está lista para cargar. Consulta import_status.');
  if (view.missing_permissions.length > 0) return no(view.missing_permissions[0].message);
  if (!view.can_confirm) return no('Faltan decisiones o datos por corregir antes de cargar. Consulta import_status.');
  return { ok: true, value: { view, repeated: await repeatedFilesOf(deps, view) } };
}

/** Row of the card of `import_confirm` for each repeated file. */
export const REPEATED_FILE_FIELD = 'already_loaded_';

/** Repeated files the approved card told about; it travels signed with the arguments. */
const approvedConfirm = (repeated: readonly ImportVexRepeatedFile[]) => ({ already_loaded: repeated.map((r) => r.file) });

/** The 409 of the server as the handoff the tools answer. */
function handoffOfError(error: unknown): ImportVexHandoff | null {
  if (!(error instanceof VendixHttpException) || error.errorCode !== ErrorCodes.IMPORT_VEX_HANDOFF_REQUIRED.code) return null;
  const { message, details } = error.getResponse() as {
    message: string;
    details?: { reason?: ImportVexHandoffReason; handoff?: { url?: string } };
  };
  return details?.reason && details.handoff?.url ? { reason: details.reason, message, url: details.handoff.url } : null;
}

/** Words of the block of the chat (`IMPORT_VEX_COPY.estimate`, §14.9): the person has a balance, not tokens. */
const aiUnits = (units: number): string => `${count(units, 'unidad', 'unidades')} de tu saldo de IA`;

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
  const { view, repeated } = plan.value;
  const modules = modulesOf(view);
  const loaded = modules.reduce((n, m) => n + m.create + m.update, 0);
  const saveOnly = view.confirm_mode === 'save_only';
  const changes: ToolPreview['changes'] = repeated.map((r) => ({
    field: `${REPEATED_FILE_FIELD}${r.file}`,
    label: 'Archivo repetido',
    from: null,
    to: r.message,
  }));
  modules.forEach((m, i) => changes.push({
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
    to: view.counters.ai_tokens > 0 ? aiUnits(view.counters.ai_tokens) : 'Ninguna',
  });
  if (estimate) {
    const { tokens_with_margin, plan_month_percent } = estimate;
    const percent = plan_month_percent === null ? '' : ` · ${plan_month_percent.toLocaleString('es-CO')} % de lo que trae tu plan al mes`;
    changes.push({ field: 'ai_estimate', label: 'IA estimada', from: null, to: `Hasta ${aiUnits(tokens_with_margin)}${percent}` });
  }
  const undo = !saveOnly && IMPORT_ENABLED_SCOPE.undo;
  if (undo) {
    const tz = await resolveStoreTimezoneOrDefault(deps.prisma, deps.access.context().store_id);
    changes.push({ field: 'undo_until', label: 'Puedes deshacer hasta el', from: null, to: formatStoreDate(importUndoUntil(new Date()), tz) });
  }
  const closing = saveOnly
    ? 'No hay nada nuevo por cargar: solo se guarda el archivo.'
    : undo
      ? `Puedes deshacer durante ${UNDO_WINDOW_DAYS} días, salvo lo que ya tenga movimientos posteriores.`
      : 'Revisa los conteos antes de confirmar.';
  return {
    status: 'ok',
    target: `Importación #${view.number}`,
    label: saveOnly
      ? `Guardar el archivo de la importación #${view.number}`
      : `Cargar ${count(loaded, 'registro', 'registros')} de la importación #${view.number}`,
    domain: TOOL_DOMAIN,
    changes,
    ...(repeated.length > 0 ? { approvedState: approvedConfirm(repeated) } : {}),
    message: [...repeated.map((r) => `${r.message}.`), closing].join(' '),
  };
}

async function runConfirm(deps: ImportToolDeps, args: Record<string, unknown>, context: ToolExecutionContext): Promise<string> {
  const plan = await planConfirm(deps, args, context);
  if (plan.ok === false) return plan.handoff ? failToImporter(plan.handoff) : fail(plan.message);
  const { view, repeated } = plan.value;
  // The person approved a card that did not say it: they see it first.
  const seen = args[APPROVED_STATE_ARG];
  if (repeated.length > 0 && JSON.stringify(seen) !== JSON.stringify(approvedConfirm(repeated))) {
    return fail(`${repeated.map((r) => r.message).join('. ')}. Díselo a la persona y vuelve a proponer la carga.`);
  }
  // Never `ai_review_ack`: what the AI read is reviewed by a person in the Importer (D13).
  // The rows of the conversation are reserved here, atomically: two loads in parallel cannot both pass.
  const caller = { agent_key: context.agent_key ?? 'agent', conversation_id: context.conversation_id ?? null };
  let done: Awaited<ReturnType<ImportVexEligibility['confirm']>>;
  try {
    done = await deps.eligibility.confirm(view.public_id, { revision: view.revision }, caller);
  } catch (error) {
    const handoff = handoffOfError(error);
    if (!handoff) throw error;
    return failToImporter(handoff);
  }
  return JSON.stringify({
    public_id: view.public_id,
    number: view.number,
    status: done.status,
    confirmed_revision: done.confirmed_revision,
    url: importRunUrl(view.public_id, context),
    next_step: 'La carga quedó en cola: consulta import_status hasta que termine y di cuántos registros se crearon. No digas que ya terminó.',
  });
}

// ─── Declarations ───────────────────────────────────────────────────────────

const PUBLIC_ID = { type: 'string', description: 'Identificador de la importación (public_id) que devolvió import_start.' };

export function createImportTools(deps: ImportToolDeps): RegisteredTool[] {
  const gate = { requiredPermissions: [IMPORT_PERMISSIONS.use], permissionCheck: mayUseImporter };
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
        dependencies: ['vex_render_import_handoff'],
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
      unloggedArgs: ['text'],
      preview: (args, context) => previewStart(deps, args, context),
      handler: (args, context) => runStart(deps, args, context),
    },
    {
      name: 'import_status',
      version: '1',
      domain: TOOL_DOMAIN,
      ...gate,
      readOnly: true,
      description:
        'Consulta una importación: etapa, conteos por módulo, decisiones pendientes, costo de IA y resultado de la carga. Úsala para «cómo va la importación» o «ya terminó de cargar». No la uses para responder decisiones (import_resolve) ni para cargar (import_confirm). Requiere el public_id de import_start. Devuelve esa vista, nunca el contenido del archivo. Si already_loaded trae avisos, dilos antes de proponer la carga; si requires_importer es true, muestra handoff.message y handoff.url.',
      discovery: { dependencies: ['vex_render_import_handoff'], synonyms: ['estado de la importación', 'cómo va la carga', 'terminó de importar', 'resultado de la importación'] },
      parameters: { type: 'object', properties: { public_id: PUBLIC_ID }, required: ['public_id'] },
      handler: async (args, context) => {
        const view = await readStatus(deps, await deps.access.visible(String(args.public_id ?? '')), context);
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
        'Carga en la tienda una importación ya analizada; el resumen de la tarjeta lo arma el servidor. Úsala cuando la persona aprueba cargar. No la uses para inventario, contabilidad, datos leídos con IA ni más de 500 filas por conversación: esos llevan al Importador. Requiere la revision de la última respuesta de import_status; si cambió, vuelve a resumir. Devuelve la carga en cola y el enlace; sigue con import_status.',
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
