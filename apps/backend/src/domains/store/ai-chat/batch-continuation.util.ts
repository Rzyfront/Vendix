import type {
  WriteBatchStatus,
  WriteBatchStepRecord,
  WriteBatchSummary,
} from '../vex/services/write-batch.types';

/**
 * Window in which a decided write batch without a subsequent reply is eligible
 * for automatic resume on reload. Keeps reloads/reconnects seamless without
 * reviving historical conversations from days or weeks ago.
 */
export const PENDING_BATCH_CONTINUATION_WINDOW_MS = 10 * 60 * 1000;

/** Terminal batch statuses that carry an explicit user decision for Vex. */
export const DECIDED_BATCH_STATUSES: readonly WriteBatchStatus[] = [
  'applied',
  'partially_applied',
  'failed',
  'unknown_effect',
  'rejected',
];

export interface DecidedBatchRecord {
  id: string;
  goal: string;
  status: string;
  steps: unknown;
  summary: unknown;
  finished_at: Date | null;
  /** 1-based part of a proposal split in several cards (more than 25 steps). */
  part_index?: number | null;
  part_total?: number | null;
}

export interface PendingBatchContinuation {
  batch_id: string;
  continuation: 'approved' | 'rejected';
  /**
   * A continuation turn for this batch still holds its lock (running in another
   * tab, or a cut turn still winding down on the server). The client waits and
   * asks again instead of launching a second one.
   */
  in_flight?: boolean;
}

/** How to read the `[guardado: …]` / `[sin confirmar. …]` tail of a write. */
const READ_BACK_RULE =
  '- Entre corchetes va lo que se leyó después de guardar: si dice «guardado», responde con esos valores y no con los pedidos; si dice «sin confirmar», di que se envió pero no pudiste confirmarlo y que no lo repita sin revisarlo. NO vuelvas a proponer ese cambio.';

/** Writes of the single-step path the goal carries, newest last. */
const MAX_APPLIED_READ_BACKS = 10;

/**
 * What the approved single writes read back since the person last wrote, from
 * the `tool` rows of `VexiActivityService.recordApplied` (those rows never
 * reach the model on their own). Empty when no write read anything back.
 */
export function appliedReadBackNote(
  messages: ReadonlyArray<{ role: string; tool_calls?: unknown }>,
): string {
  const lines: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, tool_calls } = messages[i];
    if (role === 'user' || lines.length >= MAX_APPLIED_READ_BACKS) break;
    if (role !== 'tool' || !Array.isArray(tool_calls)) continue;
    const call = tool_calls[0] as { name?: unknown; readback?: unknown } | null;
    if (typeof call?.readback === 'string') {
      lines.unshift(`- ${String(call.name)}: aplicado [${call.readback}]`);
    }
  }
  return lines.length
    ? ['', 'Resultado de lo aprobado:', ...lines, READ_BACK_RULE].join('\n')
    : '';
}

function asStepRecords(raw: unknown): WriteBatchStepRecord[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is WriteBatchStepRecord =>
        !!item && typeof item === 'object' && typeof (item as any).label === 'string',
    )
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

function asSummary(raw: unknown): WriteBatchSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as WriteBatchSummary;
}

function formatStepLine(step: WriteBatchStepRecord): string {
  const line = formatStepOutcome(step);
  return step.status === 'applied' && step.result_readback
    ? `${line} [${step.result_readback}]`
    : line;
}

function formatStepOutcome(step: WriteBatchStepRecord): string {
  const order = step.order ?? 0;
  const label = step.label.trim() || step.tool;
  switch (step.status) {
    case 'applied':
      return step.result_summary?.trim()
        ? `- Paso ${order} (${label}): aplicado — ${step.result_summary.trim()}`
        : `- Paso ${order} (${label}): aplicado`;
    case 'failed':
      return `- Paso ${order} (${label}): falló — ${step.error?.trim() || 'no se pudo aplicar'}`;
    case 'unknown':
      return `- Paso ${order} (${label}): sin verificar — ${step.error?.trim() || 'no se pudo confirmar si se aplicó'}`;
    case 'skipped':
      return `- Paso ${order} (${label}): omitido (por el fallo anterior)`;
    case 'unselected':
      return `- Paso ${order} (${label}): desmarcado por la persona (no se ejecutó)`;
    case 'cancelled':
      return `- Paso ${order} (${label}): cancelado`;
    default:
      return `- Paso ${order} (${label}): ${step.status}`;
  }
}

function formatBatchOutcomeDetails(batch: DecidedBatchRecord): string {
  const steps = asStepRecords(batch.steps);
  const summary = asSummary(batch.summary);
  const lines: string[] = [`Lote: "${batch.goal}".`];
  const partTotal = Number(batch.part_total ?? 1);
  if (Number.isInteger(partTotal) && partTotal > 1) {
    const partIndex = Number(batch.part_index ?? 1);
    lines.push(
      `Esta tarjeta es la parte ${partIndex} de ${partTotal} de la misma petición; las otras partes tienen su propia tarjeta y su propia decisión. NO vuelvas a proponer los cambios de las otras partes ni des por hecho lo que todavía no se ha aprobado.`,
    );
  }
  if (summary?.message) lines.push(`Resumen: ${summary.message}`);
  if (steps.length > 0) {
    lines.push('Detalle por paso:');
    for (const step of steps.slice(0, 25)) {
      lines.push(formatStepLine(step));
    }
    if (steps.some((s) => s.status === 'applied' && s.result_readback)) {
      lines.push(READ_BACK_RULE);
    }
  }
  return lines.join('\n');
}

/**
 * Server-owned internal goal for continuing a Vex turn right after a write
 * batch reaches a decided terminal status. The client never supplies prompt
 * text — only the opaque `batch_id` — so the model always sees the real
 * persisted outcome from `ai_agent_write_batches`.
 */
export function buildBatchContinuationGoal(batch: DecidedBatchRecord): string {
  const details = formatBatchOutcomeDetails(batch);
  const status = batch.status as WriteBatchStatus;

  if (status === 'rejected') {
    return [
      '(interno) La persona canceló la tarjeta de cambios; NO se aplicó ningún cambio.',
      details,
      'Instrucciones:',
      '- Confirma en una frase que no aplicaste esos cambios.',
      '- Pregunta qué quiere ajustar o sigue únicamente con lo que no dependa de esos cambios.',
      '- NO vuelvas a mostrar la misma tarjeta con los mismos datos ni propongas otra escritura sin que lo pida.',
      '- Mismo idioma y tono de la persona (español neutro, sin voseo).',
    ].join('\n');
  }

  if (status === 'unknown_effect') {
    return [
      '(interno) La persona aprobó la tarjeta de cambios, pero un paso quedó sin poder verificarse y el lote se detuvo.',
      details,
      'Instrucciones:',
      '- Explica con claridad qué cambios sí quedaron aplicados, cuál paso quedó sin verificar y cuáles se omitieron.',
      '- Pídele revisar ese paso antes de reintentar. NO reintentes ni continúes con pasos que dependan de lo que quedó sin verificar.',
      '- Mismo idioma y tono de la persona (español neutro, sin voseo).',
    ].join('\n');
  }

  if (status === 'partially_applied' || status === 'failed') {
    return [
      '(interno) La persona aprobó la tarjeta de cambios, pero ocurrió un fallo y el lote se detuvo.',
      details,
      'Instrucciones:',
      '- Explica con claridad qué cambios sí quedaron aplicados, cuál falló y por qué, y cuáles quedaron omitidos.',
      '- Propón cómo resolver el fallo.',
      '- NO continúes con pasos posteriores que dependan de lo que falló, y NO auto-apruebes ni repitas cambios ya aplicados.',
      '- Mismo idioma y tono de la persona (español neutro, sin voseo).',
    ].join('\n');
  }

  // `applied`
  return [
    '(interno) La persona aprobó la tarjeta de cambios y ya se aplicaron los cambios indicados abajo.',
    details,
    'Instrucciones:',
    '- Si falta alguna parte de la petición original de la persona (por ejemplo, un paso siguiente que dependía de estos cambios), confirma brevemente en una frase qué quedó hecho y continúa de inmediato usando los datos que ya tienes; si el siguiente paso también modifica datos, propón una tarjeta NUEVA (esta aprobación nunca aprueba escrituras siguientes).',
    '- Si estos cambios eran lo único que pidió la persona, confirma en 1 o 2 frases que ya quedó hecho con un resumen corto de lo aplicado, y NO inventes tareas nuevas.',
    '- Si el resumen de un paso dice que algo no se guardó, quedó sin confirmar o está por revisar, dilo con su nombre: NO digas que todo quedó hecho.',
    '- Si la persona desmarcó algún paso, respétalo y no lo vuelvas a proponer salvo que lo pida.',
    '- Mismo idioma y tono de la persona (español neutro, sin voseo).',
  ].join('\n');
}

/**
 * Concise system note injected when a user sends a new message before Vex
 * finished narrating a recently decided batch (e.g., typing while Vex resumes).
 * Ensures Vex sees the real outcome of the batch while answering the user's
 * new message.
 */
export function buildBatchContextNote(batch: DecidedBatchRecord): string {
  const status = batch.status as WriteBatchStatus;
  const header =
    status === 'rejected'
      ? '(interno) Antes de este mensaje, la persona canceló la tarjeta de cambios anterior (no se aplicó nada).'
      : status === 'applied'
        ? '(interno) Antes de este mensaje, la persona aprobó la tarjeta de cambios anterior y los cambios ya quedaron aplicados.'
        : '(interno) Antes de este mensaje, la persona aprobó la tarjeta de cambios anterior con resultado parcial o pendiente de verificación.';
  return [
    header,
    formatBatchOutcomeDetails(batch),
    'Ten en cuenta este resultado real al responder el nuevo mensaje de la persona. Aprobar la tarjeta anterior nunca aprueba cambios nuevos.',
  ].join('\n');
}

export function isDecidedBatchStatus(status: string): boolean {
  return (DECIDED_BATCH_STATUSES as readonly string[]).includes(status);
}

/**
 * Finds the most recent decided batch within `windowMs` that no message marks
 * as narrated through `metadata.continuation_batch_id` (its continuation turn,
 * or a person's turn that carried the batch outcome as a system note).
 *
 * Timestamps never decide it: the turn that proposed the card, or a turn that
 * was running when the card was decided, ends after `finished_at` without
 * having told Vex anything about the decision.
 */
export function findUnnarratedDecidedBatch<T extends DecidedBatchRecord>(
  batches: ReadonlyArray<T>,
  messages: ReadonlyArray<{
    role: string;
    created_at: Date | string;
    metadata?: unknown;
  }>,
  nowMs = Date.now(),
  windowMs = PENDING_BATCH_CONTINUATION_WINDOW_MS,
): T | null {
  const continuedIds = new Set<string>();

  for (const msg of messages) {
    const meta =
      msg.metadata && typeof msg.metadata === 'object' && !Array.isArray(msg.metadata)
        ? (msg.metadata as Record<string, unknown>)
        : null;
    if (typeof meta?.continuation_batch_id === 'string' && meta.continuation_batch_id) {
      continuedIds.add(meta.continuation_batch_id);
    }
  }

  for (const batch of batches) {
    if (!isDecidedBatchStatus(batch.status)) continue;
    if (!batch.finished_at) continue;
    if (continuedIds.has(batch.id)) continue;
    const finishedAt = new Date(batch.finished_at).getTime();
    if (!Number.isFinite(finishedAt)) continue;
    if (nowMs - finishedAt > windowMs) continue;
    return batch;
  }

  return null;
}
