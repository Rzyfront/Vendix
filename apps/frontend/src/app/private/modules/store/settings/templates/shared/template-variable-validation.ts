import { DestroyRef, computed, inject, signal, type Signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { catchError, debounceTime, distinctUntilChanged, filter, firstValueFrom, map, of, switchMap, tap, timeout } from 'rxjs';
import type {
  TemplateVariableIssue,
  TemplateVariableValidationRequest,
} from './template-variables.model';
import { TemplateVariablesService } from './template-variables.service';

/**
 * - `idle`: nothing to check yet.
 * - `checking`: the text changed and the backend has not answered.
 * - `valid` / `invalid`: answer of the same validator the save uses.
 * - `unavailable`: the check failed (network, 5xx) or took longer than
 *   `TEMPLATE_VARIABLE_VALIDATION_TIMEOUT_MS`; saving is not blocked because
 *   the save validates again, and its 422 marks the variables
 *   (`reportServerIssues`). The editor says so with «Reintentar».
 */
export type TemplateVariableValidationStatus = 'idle' | 'checking' | 'valid' | 'invalid' | 'unavailable';

export interface TemplateVariableValidationState {
  status: Signal<TemplateVariableValidationStatus>;
  /** Every issue the backend returned (legacy ones carry `legacy: true`). */
  issues: Signal<TemplateVariableIssue[]>;
  /** Issues new in this edit: the only ones that block saving. */
  blockingIssues: Signal<TemplateVariableIssue[]>;
  /** Invalid variables the saved content already had: a warning, never a block. */
  legacyIssues: Signal<TemplateVariableIssue[]>;
  /** Issues found but not returned (the backend sends the first 50). */
  hiddenIssueCount: Signal<number>;
  /**
   * True only with NEW invalid variables (legacy ones never block): the editor disables Guardar. A pending
   * check does not block (Guardar would flicker on every keystroke); the save
   * awaits `settled()` and re-checks instead.
   */
  blocksSave: Signal<boolean>;
  /** Why Guardar is disabled, ready for a tooltip; empty when it is not. */
  saveBlockedReason: Signal<string>;
  /**
   * Resolves with the status once the pending check (if any) answers, or
   * with `unavailable` after the timeout: Guardar never waits forever.
   */
  settled: () => Promise<TemplateVariableValidationStatus>;
  /** Asks the backend again with the same content (after `unavailable`). */
  retry: () => void;
  /**
   * The issues of a save's 422 (`TEMPLATE_VARIABLE_INVALID_001`), marked like
   * the live check's: the toast says «corrige las variables marcadas» and they
   * are. Returns false when the error carries none.
   */
  reportServerIssues: (error: unknown) => boolean;
}

export const TEMPLATE_VARIABLE_VALIDATION_DEBOUNCE_MS = 400;
/** A check that has not answered by then counts as `unavailable`. */
export const TEMPLATE_VARIABLE_VALIDATION_TIMEOUT_MS = 8000;

/** The issue list of a 422 `TEMPLATE_VARIABLE_INVALID_001` (`details.issues`, `issues_total`). */
export function readTemplateVariableIssues(error: unknown): { issues: TemplateVariableIssue[]; total: number } | null {
  const body = (error as { error?: Record<string, unknown> } | null)?.error;
  const details = (body?.['details'] ?? body) as Record<string, unknown> | undefined;
  const raw = details?.['issues'];
  if (!Array.isArray(raw)) return null;
  const issues = raw.filter(
    (item): item is TemplateVariableIssue =>
      !!item && typeof item.key === 'string' && typeof item.field === 'string' && typeof item.message === 'string',
  );
  if (!issues.length) return null;
  const total = typeof details?.['issues_total'] === 'number' ? (details['issues_total'] as number) : issues.length;
  return { issues, total };
}

/**
 * QUI-1199 (S7, D11) · Live check of the variables of an editor. It asks
 * `POST store/templates/variables/validate` (debounced, latest wins) every
 * time `request` changes, so the editor and the save apply one rule.
 * Call it in an injection context; `request` returns null while there is
 * nothing to check (still loading).
 */
export function injectTemplateVariableValidation(
  request: () => TemplateVariableValidationRequest | null,
  debounceMs = TEMPLATE_VARIABLE_VALIDATION_DEBOUNCE_MS,
): TemplateVariableValidationState {
  const service = inject(TemplateVariablesService);
  const destroyRef = inject(DestroyRef);
  const status = signal<TemplateVariableValidationStatus>('idle');
  const issues = signal<TemplateVariableIssue[]>([]);
  const total = signal(0);

  const attempt = signal(0);

  const keyed = computed(() => {
    const value = request();
    return value ? { value, key: `${attempt()}:${JSON.stringify(value)}` } : null;
  });

  const subscription = toObservable(keyed)
    .pipe(
      distinctUntilChanged((a, b) => a?.key === b?.key),
      tap((next) => {
        if (next) {
          status.set('checking');
        } else {
          status.set('idle');
          issues.set([]);
          total.set(0);
        }
      }),
      debounceTime(debounceMs),
      switchMap((next) =>
        next
          ? service.validate(next.value).pipe(
              timeout(TEMPLATE_VARIABLE_VALIDATION_TIMEOUT_MS),
              map((result) => ({ ok: true as const, issues: result.issues, total: result.issues_total ?? result.issues.length })),
              catchError(() => of({ ok: false as const, issues: [] as TemplateVariableIssue[], total: 0 })),
            )
          : of(null),
      ),
    )
    .subscribe((result) => {
      if (!result) return;
      issues.set(result.issues);
      total.set(result.total);
      status.set(
        !result.ok ? 'unavailable' : result.issues.some((item) => !item.legacy) ? 'invalid' : 'valid',
      );
    });
  destroyRef.onDestroy(() => subscription.unsubscribe());
  const status$ = toObservable(status);

  const blockingIssues = computed(() => issues().filter((item) => !item.legacy));
  const legacyIssues = computed(() => issues().filter((item) => item.legacy));
  const hiddenIssueCount = computed(() => Math.max(0, total() - issues().length));
  const blocksSave = computed(() => status() === 'invalid');
  const saveBlockedReason = computed(() => {
    if (status() !== 'invalid') return '';
    const count = blockingIssues().length;
    if (hiddenIssueCount() > 0 && !legacyIssues().length) return 'Corrige las variables que no existen antes de guardar.';
    return count === 1
      ? 'Corrige la variable que no existe antes de guardar.'
      : `Corrige las ${count} variables que no existen antes de guardar.`;
  });

  return {
    status: status.asReadonly(),
    issues: issues.asReadonly(),
    blockingIssues,
    legacyIssues,
    hiddenIssueCount,
    blocksSave,
    saveBlockedReason,
    settled: () =>
      status() === 'checking'
        ? firstValueFrom(
            status$.pipe(
              filter((value) => value !== 'checking'),
              // Debounce plus the request's own timeout, so it always resolves.
              timeout({ first: debounceMs + TEMPLATE_VARIABLE_VALIDATION_TIMEOUT_MS, with: () => of('unavailable' as const) }),
            ),
          )
        : Promise.resolve(status()),
    retry: () => attempt.update((value) => value + 1),
    reportServerIssues: (error: unknown) => {
      const found = readTemplateVariableIssues(error);
      if (!found) return false;
      issues.set(found.issues);
      total.set(found.total);
      status.set('invalid');
      return true;
    },
  };
}
