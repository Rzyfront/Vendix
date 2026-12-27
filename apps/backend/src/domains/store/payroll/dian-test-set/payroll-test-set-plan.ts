import type { DianSendBillResponse } from '../../invoicing/providers/dian-direct/interfaces/dian-response.interface';
import { TEST_SET_STALL_AFTER_MS } from '../../invoicing/dian-config/test-set-wait.util';
import type {
  PayrollTestDocumentRecord,
  PayrollTestSetSettings,
  PayrollTestSetState,
} from './payroll-test-set.types';

/** Pure rules of the payroll test set: what is missing and what goes next. */

export interface PayrollTestSetCounts {
  accepted_payrolls: number;
  accepted_adjustments: number;
  rejected: number;
  pending: number;
}

const ofKind = (
  state: PayrollTestSetState,
  kind: PayrollTestDocumentRecord['kind'],
  status: PayrollTestDocumentRecord['status'],
) => state.documents.filter((d) => d.kind === kind && d.status === status);

export function countPayrollTestSet(
  state: PayrollTestSetState,
): PayrollTestSetCounts {
  const by = (status: PayrollTestDocumentRecord['status']) =>
    state.documents.filter((d) => d.status === status).length;
  return {
    accepted_payrolls: ofKind(state, 'payroll', 'accepted').length,
    accepted_adjustments: ofKind(state, 'adjustment', 'accepted').length,
    rejected: by('rejected'),
    pending: by('pending'),
  };
}

/**
 * Everything the person asked for was accepted; resends add up. It is NOT an
 * approval: the quantities are typed by hand, and only the DIAN (its verdict on
 * the set, or its portal) says whether the company is enabled.
 */
export function isPayrollTestSetComplete(state: PayrollTestSetState): boolean {
  const counts = countPayrollTestSet(state);
  return (
    counts.accepted_payrolls >= state.required_payrolls &&
    counts.accepted_adjustments >= state.required_adjustments
  );
}

export function isStalled(
  document: PayrollTestDocumentRecord,
  now: number,
): boolean {
  return (
    document.status === 'pending' &&
    now - new Date(document.sent_at ?? 0).getTime() > TEST_SET_STALL_AFTER_MS
  );
}

/**
 * State for a new send. Another TestSetId archives the previous documents, but
 * the test counter goes on: the DIAN takes each number a single time.
 */
export function startPayrollTestRun(
  previous: unknown,
  test_set_id: string,
  settings: PayrollTestSetSettings,
): PayrollTestSetState {
  const stored =
    (previous as PayrollTestSetState | null)?.kind === 'payroll'
      ? (previous as PayrollTestSetState)
      : null;
  const { start_number, ...chosen } = settings;
  const base = {
    kind: 'payroll' as const,
    ...chosen,
    test_set_id,
    last_number: Math.max(stored?.last_number ?? 0, (start_number ?? 1) - 1),
    run: (stored?.run ?? 0) + 1,
    auto_continue: true,
    stop_reason: null,
    executed_at: null,
    checked_at: null,
  };
  if (stored?.test_set_id === test_set_id) {
    // A verdict of the DIAN on this TestSetId stands: only another one clears it.
    return { ...stored, ...base, executed_at: stored.executed_at };
  }
  const { history = [], ...archived } = (stored ??
    {}) as Partial<PayrollTestSetState>;
  const had_result = stored ? stored.documents.length > 0 : previous != null;
  return {
    ...base,
    set_verdict: null,
    documents: [],
    history: had_result ? [...history, stored ? archived : previous] : history,
  };
}

export type PlannedPayrollTestDocument = Pick<
  PayrollTestDocumentRecord,
  'kind' | 'adjustment' | 'predecessor' | 'employee'
>;

/**
 * Documents to send now: payrolls first, then the notes over accepted ones.
 * The first document of each kind travels alone, so a wrong datum costs one
 * rejection and not the whole set. Called with nothing left to wait for.
 */
export function planPayrollTestDocuments(
  state: PayrollTestSetState,
): PlannedPayrollTestDocument[] {
  const payrolls = ofKind(state, 'payroll', 'accepted');
  const missing_payrolls = state.required_payrolls - payrolls.length;
  if (missing_payrolls > 0) {
    const employees = state.documents.filter((d) => d.kind === 'payroll').length;
    return Array.from(
      { length: payrolls.length ? missing_payrolls : 1 },
      (_, i) => ({ kind: 'payroll', employee: employees + i + 1 }),
    );
  }

  const notes = ofKind(state, 'adjustment', 'accepted');
  const missing_notes = state.required_adjustments - notes.length;
  if (missing_notes <= 0) return [];

  // A document already replaced or deleted cannot be adjusted again: the note
  // that replaced it takes its place.
  const adjusted = new Set(notes.map((d) => d.predecessor));
  const live = [
    ...payrolls,
    ...notes.filter((d) => d.adjustment === 'replace'),
  ].filter((d) => !adjusted.has(d.number));

  let replaced = notes.filter((d) => d.adjustment === 'replace').length;
  let deleted = notes.length - replaced;
  let remaining = live.length;
  const plan: PlannedPayrollTestDocument[] = [];
  for (const target of live.slice(0, notes.length ? missing_notes : 1)) {
    // Never delete the last one alive: there would be nothing left to adjust.
    const adjustment =
      deleted < replaced && remaining > 1 ? 'delete' : 'replace';
    if (adjustment === 'delete') {
      deleted += 1;
      remaining -= 1;
    } else {
      replaced += 1;
    }
    plan.push({
      kind: 'adjustment',
      adjustment,
      predecessor: target.number,
      employee: target.employee,
    });
  }
  return plan;
}

const text = (response: DianSendBillResponse) =>
  [response.status_message, ...(response.error_messages ?? [])].filter(Boolean);

/**
 * The DIAN closed the set as approved AND took some payroll of ours. Its word on
 * the set alone is not enough: the TestSetId of the invoices, pasted here by
 * mistake, also answers «Aceptado».
 */
export function isPayrollSetApproved(state: PayrollTestSetState): boolean {
  return (
    state.set_verdict === 'accepted' &&
    countPayrollTestSet(state).accepted_payrolls > 0
  );
}

/**
 * «Set de prueba con identificador … se encuentra Aceptado|Rechazado». A verdict
 * that names another set says nothing about this one.
 */
export function readSetVerdict(
  response: DianSendBillResponse,
  test_set_id: string,
): PayrollTestSetState['set_verdict'] {
  const match = text(response)
    .join(' ')
    .match(/set de prueba[^.]*?(\bno )?se encuentra (aceptado|rechazado)/i);
  if (!match || match[1]) return null;
  const [named] = match[0].match(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i) ?? [];
  if (named && named.toLowerCase() !== test_set_id.trim().toLowerCase()) {
    return null;
  }
  return match[2].toLowerCase() === 'aceptado' ? 'accepted' : 'rejected';
}

/** Codes the DIAN uses while it has not decided: 98 in process, 66 not found. */
const UNDECIDED_CODES = new Set(['98', '66']);

/** Verdict of one document, or `null` while there is none. */
export function readDocumentVerdict(
  response: DianSendBillResponse,
): { status: 'accepted' | 'rejected'; messages: string[] } | null {
  // A failed connection or a SOAP fault says nothing about the document.
  if (response.is_soap_fault || response.failure_class) return null;
  if (response.success) return { status: 'accepted', messages: [] };
  const errors = response.error_messages ?? [];
  if (UNDECIDED_CODES.has(response.status_code)) return null;
  if (!response.has_dian_verdict && errors.length === 0) return null;
  const messages = errors.length ? errors : text(response);
  return { status: 'rejected', messages: messages.slice(0, 10) };
}
