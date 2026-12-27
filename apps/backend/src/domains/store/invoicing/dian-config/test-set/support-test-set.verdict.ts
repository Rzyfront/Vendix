import {
  indexDocumentsByZipKey,
  rejectionMessages,
  type TestSetZipAggregate,
  type TestSetZipVerdict,
} from '../test-set-zip-aggregate.util';
import {
  DEFAULT_SUPPORT_TEST_SET,
  readSupportTestSetComposition,
  type SupportTestSetComposition,
} from './support-test-set.composition';

/** Lectura pura del lote de documento soporte: veredicto y vista de pantalla. */

export type SupportTestSetRowStatus =
  | 'accepted'
  | 'rejected'
  | 'pending'
  /** Nota firmada que espera a que la DIAN registre su documento. */
  | 'held'
  /** La DIAN no acusó recibo: no llegó a validarse. */
  | 'not_received'
  /** Vendix no lo envió: la DIAN no tiene nada que responder. */
  | 'not_sent';

export interface SupportTestSetRow {
  number: string;
  kind: 'support_document' | 'support_adjustment_note';
  status: SupportTestSetRowStatus;
  messages: string[];
}

export interface SupportTestSetKindCounts {
  sent: number;
  accepted: number;
  rejected: number;
  pending: number;
  held: number;
  not_sent: number;
}

export interface SupportTestSetView {
  defaults: SupportTestSetComposition;
  composition: SupportTestSetComposition;
  documents: SupportTestSetKindCounts;
  notes: SupportTestSetKindCounts;
  rows: SupportTestSetRow[];
  /** Las notas guardadas ya se pueden enviar: sus documentos están aceptados. */
  can_send_notes: boolean;
  /**
   * Con qué quedó aprobado: la DIAN dijo que el set está aceptado (`dian`), o
   * se alcanzó el mínimo que escribió la persona (`minimum`). `unconfirmed`:
   * dijo que está aceptado, pero nunca le aceptó un documento a Vendix, así
   * que el identificador puede ser el de otro set.
   */
  approval: 'dian' | 'minimum' | 'unconfirmed' | null;
}

type StoredResult = Record<string, any>;

/** Números que un envío tomó de una numeración de pruebas. */
export interface UsedTestNumbers {
  resolution_id: number;
  from: number;
  to: number;
}

/** Todos los bloques tomados, no solo el del último envío. */
export function readUsedNumbers(last_test_result: unknown): UsedTestNumbers[] {
  const blocks = (last_test_result as StoredResult | null)?.used_numbers;
  return Array.isArray(blocks) ? blocks : [];
}

const NOTE = 'support_adjustment_note' as const;

/** «Set de prueba con identificador … se encuentra Aceptado.» */
const CLOSED_SET =
  /set\s+de\s+pruebas?\s+con\s+identificador\s+([0-9a-f-]{8,})\s+se\s+encuentra\s+aceptado/i;

type TestSetClosure = NonNullable<TestSetZipAggregate['closure']>;

/**
 * La respuesta con la que la DIAN dice que ESTE set ya está aceptado. Llega en
 * cada documento enviado después, sea como veredicto o al recibirlo.
 */
export function findTestSetClosure(
  result: StoredResult,
  verdicts: Record<string, TestSetZipVerdict> = result?.zip_verdicts ?? {},
): TestSetClosure | null {
  const test_set_id = String(result?.test_set_id ?? '').toLowerCase();
  if (!test_set_id) return null;
  const answers: any[] = [
    ...Object.values(verdicts),
    ...(Array.isArray(result.submissions) ? result.submissions : []),
  ];
  for (const answer of answers) {
    const message = answerTexts(answer).find((text) => {
      const id = CLOSED_SET.exec(text)?.[1]?.toLowerCase();
      // La DIAN puede nombrarlo completo o solo por su primer bloque.
      return !!id && test_set_id.startsWith(id);
    });
    if (!message) continue;
    return {
      status_code: String(answer.status_code ?? ''),
      status_message: message,
      ...(answer.raw_response ? { raw_response: answer.raw_response } : {}),
    };
  }
  return null;
}

function answerTexts(answer: any): string[] {
  return [
    answer?.status_message,
    ...(answer?.error_messages ?? []),
    ...(answer?.rejection_rules ?? []).map((rule: any) => rule?.message),
  ].filter((text): text is string => typeof text === 'string');
}

/**
 * ¿Un envío guardado pudo llegar a este set? Sin eso, «ya está aceptado» no
 * prueba nada: también lo responde el set de otro documento pegado por error.
 */
export function mayHaveReachedTestSet(
  result: StoredResult,
  test_set_id: string | null,
): boolean {
  if (!test_set_id || result?.test_set_id !== test_set_id) return false;
  if (result.reached_before === true || hasAcceptedDocument(result)) return true;
  if (findTestSetClosure(result)) return false;
  // El proceso murió a mitad del envío: el último documento pudo llegar.
  if (result.sending === true) return true;
  const submissions: any[] = Array.isArray(result.submissions)
    ? result.submissions
    : [];
  return submissions.some((s) => s?.zip_key || s?.status_code === 'TIMEOUT');
}

function hasAcceptedDocument(
  result: StoredResult,
  verdicts: Record<string, TestSetZipVerdict> = result?.zip_verdicts ?? {},
): boolean {
  return Object.values(verdicts).some((verdict) => verdict?.success === true);
}

/** ¿La DIAN ya le aceptó a Vendix algún documento de este set? */
export function hasAcceptedInTestSet(
  result: StoredResult,
  test_set_id: string | null,
): boolean {
  if (!test_set_id || result?.test_set_id !== test_set_id) return false;
  return result.accepted_before === true || hasAcceptedDocument(result);
}

/** El cierre que cuenta como aprobación de documento soporte. */
function provenClosure(
  result: StoredResult,
  verdicts?: Record<string, TestSetZipVerdict>,
): TestSetClosure | null {
  if (result?.reached_before !== true && !hasAcceptedDocument(result, verdicts)) {
    return null;
  }
  return findTestSetClosure(result, verdicts);
}

/**
 * Veredicto del lote. Aprueba cuando la DIAN aceptó el mínimo de CADA tipo:
 * con el mínimo global de facturación, un solo documento aprobaría el set.
 * También aprueba si la DIAN responde que el set ya está aceptado: un envío
 * anterior lo completó aunque Vendix no haya recibido todas las respuestas.
 */
export function aggregateSupportTestSet(
  result: StoredResult,
  zip_keys: string[],
  verdicts: Record<string, TestSetZipVerdict>,
): TestSetZipAggregate {
  const composition =
    readSupportTestSetComposition(result?.composition) ??
    DEFAULT_SUPPORT_TEST_SET;
  const documents = indexDocumentsByZipKey(result);
  const keys = [...new Set(zip_keys.filter(Boolean))];
  const accepted = keys.filter((k) => verdicts[k]?.success === true);
  const rejected = keys.filter((k) => verdicts[k]?.success === false);
  const pending = keys.filter((k) => !verdicts[k]);
  const notesIn = (list: string[]) =>
    list.filter((k) => documents[k]?.kind === NOTE).length;

  const accepted_notes = notesIn(accepted);
  const accepted_docs = accepted.length - accepted_notes;
  const pending_notes = notesIn(pending);
  const pending_docs = pending.length - pending_notes;
  const held_notes = sendableHeldNotes({ ...result, zip_verdicts: verdicts }).length;

  const closure = provenClosure(result, verdicts);
  const success =
    !!closure ||
    (accepted_docs >= composition.min_support_documents &&
      accepted_notes >= composition.min_adjustment_notes);
  // Con notas guardadas el lote sigue vivo solo si todavía puede aprobarse.
  const reachable =
    accepted_docs + pending_docs >= composition.min_support_documents &&
    accepted_notes + pending_notes + held_notes >=
      composition.min_adjustment_notes;
  const is_pending =
    !success && (pending.length > 0 || (held_notes > 0 && reachable));

  return {
    counts: {
      total: keys.length,
      resolved: accepted.length + rejected.length,
      rejected: rejected.length,
      accepted: accepted.length,
      pending: pending.length,
    },
    primary_key: success ? accepted[0] : (rejected[0] ?? null),
    success,
    pending: is_pending,
    rejected: !success && !is_pending,
    ...(closure ? { closure } : {}),
  };
}

/**
 * Notas retenidas que todavía sirven: la DIAN rechaza una nota cuyo documento
 * soporte no aceptó, así que esa no se envía.
 */
export function sendableHeldNotes(result: StoredResult): { name: string }[] {
  const useless = notesWithoutDocument(result);
  return heldNotes(result).filter((note) => !useless.has(note.name));
}

/** Tope del aviso «se están enviando»: si el proceso muere, no bloquea siempre. */
const SENDING_NOTES_TTL_MS = 30 * 60_000;

/** Otra persona o pestaña está enviando ahora mismo las notas retenidas. */
export function isSendingHeldNotes(result: StoredResult): boolean {
  const started = Date.parse(result?.note_phase?.sending_at ?? '');
  return Date.now() - started < SENDING_NOTES_TTL_MS;
}

/** Las notas retenidas solo sirven si sus documentos ya están en la DIAN. */
export function canSendHeldNotes(result: StoredResult): boolean {
  if (result?.abandoned === true || sendableHeldNotes(result).length === 0) {
    return false;
  }
  const composition =
    readSupportTestSetComposition(result.composition) ??
    DEFAULT_SUPPORT_TEST_SET;
  const documents = buildRows(result).filter((r) => r.kind !== NOTE);
  return (
    documents.every((r) => r.status !== 'pending') &&
    documents.filter((r) => r.status === 'accepted').length >=
      composition.min_support_documents
  );
}

export function buildSupportTestSetView(
  last_test_result: unknown,
): SupportTestSetView {
  const result = (last_test_result ?? {}) as StoredResult;
  // Un lote descartado conserva sus cantidades, no su resultado.
  const rows = result.abandoned === true ? [] : buildRows(result);
  return {
    defaults: { ...DEFAULT_SUPPORT_TEST_SET },
    composition: readSupportTestSetComposition(result.composition) ?? {
      ...DEFAULT_SUPPORT_TEST_SET,
    },
    documents: countRows(rows.filter((r) => r.kind !== NOTE)),
    notes: countRows(rows.filter((r) => r.kind === NOTE)),
    rows,
    can_send_notes: canSendHeldNotes(result) && !isSendingHeldNotes(result),
    approval: readApproval(result),
  };
}

export function readApproval(result: StoredResult): SupportTestSetView['approval'] {
  if (result.abandoned === true || result.dian_response?.success !== true) {
    return null;
  }
  if (!provenClosure(result)) return 'minimum';
  // Un acuse solo dice que el envío salió, no que el set sea el de este documento.
  return result.accepted_before === true || hasAcceptedDocument(result)
    ? 'dian'
    : 'unconfirmed';
}

function heldNotes(result: StoredResult): { name: string }[] {
  const deferred = result?.note_phase?.deferred;
  return Array.isArray(deferred) ? deferred : [];
}

/** Archivos de las notas cuyo documento soporte la DIAN rechazó o no recibió. */
function notesWithoutDocument(result: StoredResult): Set<string> {
  const documents: any[] = Array.isArray(result?.documents)
    ? result.documents
    : [];
  const failed = new Set(
    readRows(result)
      .filter((r) =>
        ['rejected', 'not_received', 'not_sent'].includes(r.status),
      )
      .map((r) => r.number),
  );
  return new Set(
    documents
      .filter((doc) => doc.kind === NOTE && failed.has(doc.references))
      .map((doc) => doc.file_name),
  );
}

const WRONG_SET_HINT =
  'Vendix no había enviado nada a ese set. Revisa que el identificador sea el de documento soporte en el portal de la DIAN.';

function buildRows(result: StoredResult): SupportTestSetRow[] {
  const unproven = !!findTestSetClosure(result) && !provenClosure(result);
  return listRows(result).map((row) =>
    unproven && row.messages.some((message) => CLOSED_SET.test(message))
      ? { ...row, messages: [...row.messages, WRONG_SET_HINT] }
      : row,
  );
}

function listRows(result: StoredResult): SupportTestSetRow[] {
  const useless = notesWithoutDocument(result);
  return readRows(result).map(({ file_name, ...row }) =>
    row.status === 'held' && useless.has(file_name)
      ? {
          ...row,
          status: 'not_sent',
          messages: [
            'No se envió: la DIAN no aceptó el documento soporte que corrige.',
          ],
        }
      : row,
  );
}

function readRows(
  result: StoredResult,
): (SupportTestSetRow & { file_name: string })[] {
  const documents: any[] = Array.isArray(result?.documents)
    ? result.documents
    : [];
  const submissions: any[] = Array.isArray(result.submissions)
    ? result.submissions
    : [];
  const verdicts = (result.zip_verdicts ?? {}) as Record<
    string,
    TestSetZipVerdict
  >;
  const held = new Set(heldNotes(result).map((note) => note.name));

  return documents.map((doc) => {
    // El último envío manda: una nota retenida puede haberse reintentado.
    const submission = submissions
      .filter((s) => s?.file_name === doc.file_name)
      .pop();
    const verdict = submission?.zip_key
      ? verdicts[submission.zip_key]
      : undefined;
    const row = {
      file_name: String(doc.file_name ?? ''),
      number: String(doc.number ?? ''),
      kind: doc.kind === NOTE ? NOTE : ('support_document' as const),
    };
    if (verdict) {
      return {
        ...row,
        status: verdict.success ? ('accepted' as const) : ('rejected' as const),
        messages: verdict.success
          ? []
          : withFallback(rejectionMessages(verdict), verdict.status_message),
      };
    }
    if (submission?.zip_key) {
      return { ...row, status: 'pending' as const, messages: [] };
    }
    if (held.has(doc.file_name)) {
      return {
        ...row,
        status: 'held' as const,
        messages: submissionErrors(submission),
      };
    }
    return {
      ...row,
      status: submission ? ('not_received' as const) : ('not_sent' as const),
      messages: submission
        ? submissionErrors(submission)
        : ['Este documento no se envió.'],
    };
  });
}

function submissionErrors(submission: any): string[] {
  if (!submission) return [];
  const rules = (submission.rejection_rules ?? []).map((r: any) =>
    r.code && r.code !== 'DIAN_VALIDATION' ? `${r.code}: ${r.message}` : r.message,
  );
  return withFallback(
    [...new Set<string>([...rules, ...(submission.error_messages ?? [])])],
    submission.error ?? submission.status_message,
  );
}

function withFallback(messages: string[], fallback?: string): string[] {
  const clean = messages.filter(Boolean);
  return clean.length ? clean : fallback ? [fallback] : [];
}

function countRows(rows: SupportTestSetRow[]): SupportTestSetKindCounts {
  const count = (status: SupportTestSetRowStatus) =>
    rows.filter((r) => r.status === status).length;
  return {
    sent: rows.length - count('held') - count('not_sent'),
    accepted: count('accepted'),
    rejected: count('rejected') + count('not_received'),
    pending: count('pending'),
    held: count('held'),
    not_sent: count('not_sent'),
  };
}
