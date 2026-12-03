import { Injector, Signal, computed } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { AbstractControl, AsyncValidatorFn, ValidationErrors } from '@angular/forms';
import {
  Observable,
  catchError,
  map,
  merge,
  of,
  scan,
  startWith,
  switchMap,
  timer,
} from 'rxjs';

import { isUnchangedStoreSlug, normalizeStoreSlug } from './store-slug.util';

/** Shape returned by every `GET .../slug-availability` endpoint (`data`). */
export interface StoreSlugAvailability {
  available: boolean;
  reason?: 'taken' | 'invalid';
}

export type StoreSlugAvailabilityCheck = (
  slug: string,
) => Observable<StoreSlugAvailability>;

export interface StoreSlugAvailabilityOptions {
  /** Slug currently persisted (edit mode). Equal values skip the request. */
  originalValue?: () => string | null | undefined;
  /** Debounce before hitting the API. Default 400 ms. */
  debounceMs?: number;
}

export const STORE_SLUG_DEFAULT_DEBOUNCE_MS = 400;

/**
 * Async validator that checks store-slug availability against the backend
 * (QUI-1003). Same mold as `usernameAvailabilityValidator`:
 *
 * - Debounced via `timer()`: Angular unsubscribes the previous async validator
 *   observable when the value changes, so stale results never apply.
 * - Empty values (the sync `required` handles them) and the unchanged slug are
 *   valid without a request.
 * - Errors: `{ slugTaken: true }` or `{ slugInvalid: true }`.
 *
 * Unlike the username validator, a failed check BLOCKS the save with
 * `{ slugUnverified: true }`: a slug that was not verified must not be saved
 * (Rafael, 3-dic).
 */
export function storeSlugAvailabilityValidator(
  check: StoreSlugAvailabilityCheck,
  options: StoreSlugAvailabilityOptions = {},
): AsyncValidatorFn {
  const debounceMs = options.debounceMs ?? STORE_SLUG_DEFAULT_DEBOUNCE_MS;

  return (control: AbstractControl): Observable<ValidationErrors | null> => {
    const slug = normalizeStoreSlug(control.value);
    if (!slug) return of(null);
    if (isUnchangedStoreSlug(slug, options.originalValue?.())) return of(null);

    return timer(debounceMs).pipe(
      switchMap(() => check(slug)),
      map((res): ValidationErrors | null => {
        if (res.available) return null;
        return res.reason === 'invalid'
          ? { slugInvalid: true }
          : { slugTaken: true };
      }),
      catchError(() => of({ slugUnverified: true })),
    );
  };
}

export const STORE_SLUG_REQUIRED_MESSAGE = 'El slug es obligatorio.';
export const STORE_SLUG_INVALID_MESSAGE =
  'Formato inválido: usa minúsculas, números y guiones (ej. tienda-central).';
export const STORE_SLUG_TAKEN_MESSAGE =
  'No disponible: otra tienda de la organización ya usa este slug.';
export const STORE_SLUG_UNVERIFIED_MESSAGE =
  'No se pudo verificar el slug. Vuelve a intentarlo en unos segundos.';

/** Status published to parents that gate their own save button. */
export type StoreSlugStatus = 'valid' | 'pending' | 'invalid';

export interface StoreSlugFieldState {
  /** `true` while the availability check is running. */
  pending: Signal<boolean>;
  /** `true` when the changed slug was confirmed free. */
  available: Signal<boolean>;
  /** Message for the current slug error, `null` otherwise. */
  error: Signal<string | null>;
}

/** Message for the slug errors set by the sync and async validators. */
export function storeSlugErrorMessage(control: AbstractControl): string | null {
  if (control.hasError('slugTaken')) return STORE_SLUG_TAKEN_MESSAGE;
  if (control.hasError('slugUnverified')) return STORE_SLUG_UNVERIFIED_MESSAGE;
  if (control.hasError('slugInvalid') || control.hasError('slugFormat')) {
    return STORE_SLUG_INVALID_MESSAGE;
  }
  if (control.hasError('required') && (control.dirty || control.touched)) {
    return STORE_SLUG_REQUIRED_MESSAGE;
  }
  return null;
}

/**
 * Bridges a slug control's async state into signals so zoneless templates
 * re-render when the check starts/finishes. Must run in an injection context
 * (constructor or field initializer) because it uses `toSignal`; otherwise pass
 * an `injector` (e.g. when the form is built in `ngOnInit`).
 */
export function createStoreSlugFieldState(
  control: AbstractControl,
  originalValue: () => string | null | undefined = () => null,
  injector?: Injector,
): StoreSlugFieldState {
  // Counter bumps on every value/status emission so the computeds below
  // re-read the (non-signal) control state.
  const version = toSignal(
    merge(control.statusChanges, control.valueChanges).pipe(
      scan((n) => n + 1, 0),
      startWith(0),
    ),
    { initialValue: 0, injector },
  );

  const pending = computed(() => (version(), control.pending));

  const available = computed(() => {
    version();
    const slug = normalizeStoreSlug(control.value);
    if (!slug || control.disabled || control.status !== 'VALID') return false;
    return !isUnchangedStoreSlug(slug, originalValue());
  });

  const error = computed(() => (version(), storeSlugErrorMessage(control)));

  return { pending, available, error };
}

/** Maps a slug control to the status a parent uses to gate its save. */
export function storeSlugStatusOf(control: AbstractControl): StoreSlugStatus {
  if (control.disabled || control.valid) return 'valid';
  return control.pending ? 'pending' : 'invalid';
}
