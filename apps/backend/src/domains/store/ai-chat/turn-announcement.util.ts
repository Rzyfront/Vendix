import { stripMarkdownForSpeech } from '../vexi/vexi-speech.markdown';
import type { ChatTurnRecord, ChatTurnStatus } from './chat-turn-journal.service';

/**
 * QUI-1446 · Lo que el muñequito de Vex cuenta desde fuera de su pantalla: en
 * qué paso va, cómo terminó de verdad y el resumen corto que lee en voz alta.
 * Todo sale de lo ya guardado: aquí no se llama a ningún modelo.
 */

/** Avance de una tarea: «Paso 2 de 5». */
export interface TurnProgress {
  step: number;
  total: number;
}

/** Qué espera Vex de la persona cuando el turno quedó en `needs_approval`. */
export type TurnNeed = 'approval' | 'answer';

/** Cierres del agente que nunca pueden anunciarse como «Listo». */
const UNFINISHED_OUTCOMES = ['failed', 'blocked', 'unknown_effect'];
const UNFINISHED_BATCHES = ['partially_applied', 'failed', 'unknown_effect'];

/** Pasos que ya no cuentan: la persona los quitó o no aplican. */
const LEFT_OUT = ['unselected', 'skipped'];
/** Pasos que todavía no terminan, tanto del plan como de una tarjeta. */
const OPEN = ['pending', 'in_progress', 'running', 'waiting_user'];

/**
 * El turno cerró bien como transporte, pero la tarea no: quedó una pregunta, o
 * algo falló o quedó a medias. `null` = terminó.
 */
export function closingOf(
  result: {
    success?: boolean;
    exhausted?: boolean;
    cut_short?: boolean;
    tool_failed?: boolean;
    aborted?: boolean;
    awaiting_input?: boolean;
    plan_continue?: boolean;
    pending_continuation?: boolean;
    execution?: { outcome?: string };
  },
  batchStatus?: string | null,
): 'answer' | 'incomplete' | null {
  if (result.aborted) return null;
  if (
    result.awaiting_input ||
    result.execution?.outcome === 'needs_user_input'
  )
    return 'answer';
  const unfinished =
    result.success === false ||
    result.exhausted === true ||
    result.cut_short === true ||
    // Verified on the server: a query that failed on the way does not undo it.
    (result.tool_failed === true &&
      result.execution?.outcome !== 'completed_verified') ||
    result.plan_continue === true ||
    result.pending_continuation === true ||
    UNFINISHED_OUTCOMES.includes(result.execution?.outcome ?? '') ||
    UNFINISHED_BATCHES.includes(batchStatus ?? '');
  return unfinished ? 'incomplete' : null;
}

/** Cómo se anuncia el turno en el panel, a partir de cómo cerró. */
export function announcedOutcome(
  record: Pick<ChatTurnRecord, 'status' | 'closing'>,
): { status: ChatTurnStatus; needs?: TurnNeed } {
  if (record.status === 'needs_approval')
    return { status: 'needs_approval', needs: 'approval' };
  if (record.status !== 'done' || !record.closing)
    return { status: record.status };
  return record.closing === 'answer'
    ? { status: 'needs_approval', needs: 'answer' }
    : { status: 'failed' };
}

/** «Paso N de M» de una lista de pasos guardada, o `undefined` si no dice nada. */
export function progressOf(steps: unknown): TurnProgress | undefined {
  if (!Array.isArray(steps)) return undefined;
  const statuses = steps
    .map((step) => (step as { status?: unknown } | null)?.status)
    .filter(
      (status): status is string =>
        typeof status === 'string' && !LEFT_OUT.includes(status),
    );
  const total = statuses.length;
  if (total < 2) return undefined;
  const ended = statuses.filter((status) => !OPEN.includes(status)).length;
  return { step: Math.min(ended + 1, total), total };
}

const MAX_SPOKEN_CHARS = 260;
const MAX_SPOKEN_SENTENCES = 2;
/** Fin de frase; el punto de «Sr.», «Cra.», «S.A.S.» o «p. m.» no lo es. */
const SENTENCE_END =
  /(?<=[.!?…])(?<!(?<![\p{L}\p{N}])(?:\p{L}|sra?|srta|sres|dra?|ing|lic|cra|cr|kra|cll?|calle|dg|tv|av|avda|apto|n[or]o?|núm|tel|cel|uds?|ref|art|pág|aprox|máx|mín|cant|ltda|cía)\.)\s+/iu;

/** Una o dos frases del resultado, sin tablas, código, títulos ni formato. */
export function shortSpokenSummary(content: string): string {
  const prose = content
    .replace(/```[\s\S]*?(```|$)/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*\|/.test(line) && !/^\s{0,3}#{1,6}\s/.test(line))
    .map((line) => stripMarkdownForSpeech(line))
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .map((line) => (/[.!?…:;,]$/.test(line) ? line : `${line}.`))
    .join(' ');
  const sentences = prose.split(SENTENCE_END).filter(Boolean);
  let summary = '';
  for (const sentence of sentences.slice(0, MAX_SPOKEN_SENTENCES)) {
    const next = summary ? `${summary} ${sentence}` : sentence;
    if (next.length > MAX_SPOKEN_CHARS) break;
    summary = next;
  }
  if (summary || !sentences.length) return summary;
  const cut = sentences[0].slice(0, MAX_SPOKEN_CHARS);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : cut.length)}…`;
}

/**
 * Lo que se oye al terminar. `discreet`: la persona no quiere oír datos ni
 * valores en voz alta, así que no sale nada del contenido de la respuesta.
 */
export function spokenAnnouncement(
  outcome: { status: ChatTurnStatus; needs?: TurnNeed },
  answer: string | null,
  discreet: boolean,
): string {
  if (outcome.status === 'needs_approval')
    return outcome.needs === 'answer'
      ? 'Te necesito: tengo una pregunta para poder seguir.'
      : 'Te necesito: hay un cambio esperando tu aprobación.';
  if (outcome.status !== 'done')
    return 'No pude terminar la tarea. Ábrela para ver qué pasó.';
  const summary = discreet || !answer ? '' : shortSpokenSummary(answer);
  return summary
    ? `Listo. ${summary}`
    : 'Listo, ya terminé. El resultado te espera en la conversación.';
}
