import {
  LEARNING_LIMITS,
  readLearningContent,
  readLearningExam,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import type { RouteDoc } from './learning-route-doc';

/**
 * Copia en este navegador de lo que todavía no llega al servidor (misma idea que
 * `email-template-draft.ts`): si se cierra la pestaña o se cae la conexión, el
 * editor la ofrece con «Recuperar borrador» la próxima vez.
 */
export interface LocalRouteDraft {
  v: 1;
  doc: RouteDoc;
  /** Revisión del servidor sobre la que se escribió. */
  revision?: number;
  saved_at: string;
}

const KEY_PREFIX = 'vx:learning-route-draft';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** `null` sin saber quién edita: una llave compartida mezclaría borradores. */
export function localDraftKey(userId: number | null | undefined, routeId: number): string | null {
  return userId ? `${KEY_PREFIX}:${userId}:${routeId}` : null;
}

export function readLocalDraft(key: string, now = Date.now()): LocalRouteDraft | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const value = JSON.parse(raw) as LocalRouteDraft;
    const age = now - new Date(value?.saved_at).getTime();
    if (value?.v !== 1 || !(age <= MAX_AGE_MS) || !isReadable(value.doc)) {
      clearLocalDraft(key);
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

/** `false` si el navegador no la aceptó (lleno o bloqueado). */
export function writeLocalDraft(key: string, doc: RouteDoc, revision?: number): boolean {
  try {
    const draft: LocalRouteDraft = { v: 1, doc, revision, saved_at: new Date().toISOString() };
    localStorage.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function clearLocalDraft(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Sin almacenamiento no hay nada que limpiar.
  }
}

export function sameDoc(a: RouteDoc, b: RouteDoc): boolean {
  return canonical(a) === canonical(b);
}

/** Sin depender del orden de las claves ni de `copy_audio_from`, que el servidor no devuelve. */
function canonical(doc: RouteDoc): string {
  return JSON.stringify(doc, (key, value: unknown) => {
    if (key === 'copy_audio_from') return undefined;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
  });
}

function isReadable(doc: RouteDoc | undefined): boolean {
  return (
    !!doc &&
    typeof doc.title === 'string' &&
    typeof doc.summary === 'string' &&
    typeof doc.description === 'string' &&
    Array.isArray(doc.industries) &&
    Array.isArray(doc.roles) &&
    readLearningExam(doc.exam).ok &&
    Array.isArray(doc.slides) &&
    doc.slides.length <= LEARNING_LIMITS.slides &&
    doc.slides.every(
      (slide) =>
        typeof slide?.key === 'string' &&
        typeof slide.title === 'string' &&
        typeof slide.script === 'string' &&
        readLearningContent(slide.content).ok,
    )
  );
}
