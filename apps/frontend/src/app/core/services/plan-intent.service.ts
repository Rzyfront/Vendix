import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, of } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../environments/environment';
import { AuthFacade } from '../store/auth/auth.facade';
import {
  PlanIntentCycle,
  PlanIntentSource,
  isPlanIntentExpired,
  normalizeIntentCycle,
} from './plan-intent.util';

/**
 * localStorage key. It deliberately does NOT live in the list of keys that
 * `AuthService.clearAllAuthData()` removes (an explicit allow-list of
 * `vendix_auth_state`, `vendix_user_environment` and legacy keys), because the
 * intent is captured BEFORE signup/login and must survive the session wipe that
 * `registerOwner()` performs.
 */
export const PLAN_INTENT_STORAGE_KEY = 'vendix_plan_intent';

export interface PurchaseStoreOption {
  id: number;
  name: string;
  slug: string;
  last_used?: boolean;
}

export interface PlanIntent {
  /** Plan row code or id; null when the visitor came from the trial buttons. */
  plan: string | null;
  cycle: PlanIntentCycle | null;
  source: PlanIntentSource;
  /** ISO timestamp. Starts the 7-day TTL. */
  chosen_at: string;
  /** Set by the onboarding step «Pagar <plan>»: open checkout after the env switch. */
  checkout_on_enter?: boolean;
}

export interface CapturePlanIntentInput {
  plan?: string | null;
  cycle?: string | null;
  source?: PlanIntentSource;
  checkoutOnEnter?: boolean;
}

@Injectable({ providedIn: 'root' })
export class PlanIntentService {
  private readonly http = inject(HttpClient);
  private readonly authFacade = inject(AuthFacade);
  private readonly apiUrl = `${environment.apiUrl}/auth/intended-plan`;

  /** Last known intent (signal mirror of localStorage). */
  readonly intent = signal<PlanIntent | null>(null);

  /**
   * Stores the intent. Without `plan` the source is `trial`; with it, `pricing`
   * unless told otherwise. Re-capturing the same plan+cycle keeps `chosen_at`
   * so the 7-day window is not extended (mirrors the server).
   */
  capture(input: CapturePlanIntentInput): PlanIntent {
    const plan = input.plan ? String(input.plan) : null;
    const cycle = normalizeIntentCycle(input.cycle);
    const source: PlanIntentSource =
      input.source ?? (plan ? 'pricing' : 'trial');

    const previous = this.read();
    const sameChoice =
      !!previous && previous.plan === plan && previous.cycle === cycle;

    const next: PlanIntent = {
      plan,
      cycle,
      source,
      chosen_at: sameChoice ? previous!.chosen_at : new Date().toISOString(),
      ...(input.checkoutOnEnter ? { checkout_on_enter: true } : {}),
    };
    this.write(next);
    return next;
  }

  /**
   * Captures from `?plan=&cycle=`. `always` (register page) stores a `trial`
   * intent when there is no plan; without it (login page) a URL without a plan
   * leaves any existing intent untouched.
   */
  captureFromQuery(
    params: { get(name: string): string | null },
    opts: { always?: boolean } = {},
  ): PlanIntent | null {
    const plan = params.get('plan');
    if (!plan && !opts.always) return this.read();
    return this.capture({ plan, cycle: params.get('cycle') });
  }

  /** Reads the intent; an expired or malformed one is cleared and yields null. */
  read(): PlanIntent | null {
    if (typeof localStorage === 'undefined') return this.intent();
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(PLAN_INTENT_STORAGE_KEY);
    } catch {
      return null;
    }
    if (!raw) {
      this.intent.set(null);
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as PlanIntent;
      if (
        !parsed ||
        typeof parsed.chosen_at !== 'string' ||
        isPlanIntentExpired(parsed.chosen_at)
      ) {
        this.clear();
        return null;
      }
      this.intent.set(parsed);
      return parsed;
    } catch {
      this.clear();
      return null;
    }
  }

  clear(): void {
    this.intent.set(null);
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.removeItem(PLAN_INTENT_STORAGE_KEY);
    } catch {
      /* storage unavailable */
    }
  }

  /** PUT /auth/intended-plan once authenticated. No-op without a plan. */
  syncToServer(): Observable<void> {
    const intent = this.read();
    if (!intent?.plan || !this.authFacade.isAuthenticated()) return of(void 0);
    return this.http
      .put(this.apiUrl, {
        plan: intent.plan,
        ...(intent.cycle ? { billing_cycle: intent.cycle } : {}),
        source: intent.source,
      })
      .pipe(
        map(() => void 0),
        catchError(() => of(void 0)),
      );
  }

  /**
   * S8: stores the owner can buy for, last used first. Served by `/auth`
   * because a store session cannot read `/organization/stores`.
   */
  listPurchaseStores(): Observable<PurchaseStoreOption[]> {
    return this.http
      .get<{ data?: PurchaseStoreOption[] }>(`${this.apiUrl}/stores`)
      .pipe(map((res) => res?.data ?? []));
  }

  /**
   * Consumes the «Pagar» flag set in the onboarding plan step. Returns true
   * only once, so the checkout opens a single time even if several callers
   * (wizard completion, admin layout after a reload) race for it.
   */
  consumeCheckoutOnEnter(): boolean {
    const intent = this.read();
    if (!intent?.checkout_on_enter) return false;
    const { checkout_on_enter: _drop, ...rest } = intent;
    this.write(rest as PlanIntent);
    return true;
  }

  /** DELETE /auth/intended-plan (purchase done, or the visitor chose the trial). */
  clearOnServer(): Observable<void> {
    if (!this.authFacade.isAuthenticated()) return of(void 0);
    return this.http.delete(this.apiUrl).pipe(
      map(() => void 0),
      catchError(() => of(void 0)),
    );
  }

  /** Clears local + server copies (fire and forget). */
  clearEverywhere(): void {
    this.clear();
    this.clearOnServer().subscribe();
  }

  private write(intent: PlanIntent): void {
    this.intent.set(intent);
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(PLAN_INTENT_STORAGE_KEY, JSON.stringify(intent));
    } catch {
      /* storage unavailable: signal copy still serves this tab */
    }
  }
}
