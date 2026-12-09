import { DestroyRef, computed, inject, signal, type Signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { catchError, debounceTime, distinctUntilChanged, filter, firstValueFrom, map, of, switchMap, tap } from 'rxjs';
import type {
  TemplateVariableIssue,
  TemplateVariableValidationRequest,
} from './template-variables.model';
import { TemplateVariablesService } from './template-variables.service';

/**
 * - `idle`: nothing to check yet.
 * - `checking`: the text changed and the backend has not answered.
 * - `valid` / `invalid`: answer of the same validator the save uses.
 * - `unavailable`: the check failed (network); saving is not blocked because
 *   the save validates again and answers the 422 with the list.
 */
export type TemplateVariableValidationStatus = 'idle' | 'checking' | 'valid' | 'invalid' | 'unavailable';

export interface TemplateVariableValidationState {
  status: Signal<TemplateVariableValidationStatus>;
  /** Every issue the backend returned (legacy ones carry `legacy: true`). */
  issues: Signal<TemplateVariableIssue[]>;
  /** H10 · Issues new in this edit: the only ones that block saving. */
  blockingIssues: Signal<TemplateVariableIssue[]>;
  /** H10 · Invalid variables the saved content already had: a warning, never a block. */
  legacyIssues: Signal<TemplateVariableIssue[]>;
  /** r7 H1 · Issues found but not returned (the backend sends the first 50). */
  hiddenIssueCount: Signal<number>;
  /**
   * True only with NEW invalid variables (legacy ones never block): the editor disables Guardar. A pending
   * check does not block (Guardar would flicker on every keystroke); the save
   * awaits `settled()` and re-checks instead.
   */
  blocksSave: Signal<boolean>;
  /** Why Guardar is disabled, ready for a tooltip; empty when it is not. */
  saveBlockedReason: Signal<string>;
  /** Resolves with the status once the pending check (if any) answers. */
  settled: () => Promise<TemplateVariableValidationStatus>;
}

export const TEMPLATE_VARIABLE_VALIDATION_DEBOUNCE_MS = 400;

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

  const keyed = computed(() => {
    const value = request();
    return value ? { value, key: JSON.stringify(value) } : null;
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
        ? firstValueFrom(status$.pipe(filter((value) => value !== 'checking')))
        : Promise.resolve(status()),
  };
}
