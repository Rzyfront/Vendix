import { Injectable, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, firstValueFrom, of } from 'rxjs';
import { catchError, map, tap } from 'rxjs/operators';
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
  /**
   * Open the checkout when the admin panel loads: set by the onboarding step
   * «Pagar <plan>» and by the reminder link opened with a session already open.
   */
  checkout_on_enter?: boolean;
  /** Origin reported to the checkout when `checkout_on_enter` fires. */
  checkout_from?: 'onboarding' | 'login';
  /**
   * The checkout was already opened automatically after a login. A later login
   * does not reopen it by itself (the person declined or closed it); an
   * explicit `?plan=` link or the onboarding step still does.
   */
  login_prompted?: boolean;
  /** User the intent belongs to (set once it is synced/read from the server). */
  user_id?: number;
}

/** Shape returned by `GET /auth/intended-plan`. */
interface ServerIntendedPlan {
  plan: string;
  billing_cycle: string | null;
  source: PlanIntentSource;
  chosen_at: string;
}

export interface CapturePlanIntentInput {
  plan?: string | null;
  cycle?: string | null;
  source?: PlanIntentSource;
  checkoutOnEnter?: boolean;
  checkoutFrom?: 'onboarding' | 'login';
  loginPrompted?: boolean;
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
      ...(input.checkoutOnEnter && input.checkoutFrom
        ? { checkout_from: input.checkoutFrom }
        : {}),
      ...(input.loginPrompted ? { login_prompted: true } : {}),
      ...(sameChoice && previous!.user_id ? { user_id: previous!.user_id } : {}),
    };
    this.write(next);
    return next;
  }

  /**
   * Captures from `?plan=&cycle=&intent=`. `always` (register page) stores an
   * intent even without a plan: `trial` when the URL carries `intent=trial`
   * (the landing's free-trial buttons, J13), `direct` otherwise (J12). Without
   * `always` (login page) a URL without a plan leaves any existing intent
   * untouched.
   */
  captureFromQuery(
    params: { get(name: string): string | null },
    opts: { always?: boolean } = {},
  ): PlanIntent | null {
    const plan = params.get('plan');
    if (!plan && !opts.always) return this.read();
    if (plan) return this.capture({ plan, cycle: params.get('cycle') });
    return this.capture({
      plan: null,
      cycle: params.get('cycle'),
      source: params.get('intent') === 'trial' ? 'trial' : 'direct',
    });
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
        tap(() => this.bindToCurrentUser()),
        map(() => void 0),
        catchError(() => of(void 0)),
      );
  }

  /**
   * Reconciles the local copy with the server copy once the person is
   * signed in, so the plan survives another device/browser (verification link
   * opened elsewhere, login on the phone) and is not applied to the wrong user:
   * - a local intent of another user is dropped;
   * - a local intent captured before signing in (pricing, register or a
   *   `?plan=` link) is the newest choice: it is adopted and synced;
   * - otherwise the server copy wins (same plan+cycle keeps the local flags);
   * - the server has none but the local one was already this user's: the
   *   server forgot it (bought, chose the trial, expired) → forget it here.
   * A failed request leaves the local copy untouched.
   */
  async hydrateFromServer(): Promise<PlanIntent | null> {
    if (!this.authFacade.isAuthenticated()) return this.read();
    const userId = this.currentUserId();
    let local = this.read();
    if (local?.user_id && userId && local.user_id !== userId) {
      this.clear();
      local = null;
    }
    if (local?.plan && !local.user_id) {
      await firstValueFrom(this.syncToServer());
      return this.read();
    }
    let server: ServerIntendedPlan | null;
    try {
      const res = await firstValueFrom(
        this.http.get<{ data?: ServerIntendedPlan | null }>(this.apiUrl),
      );
      server = res?.data ?? null;
    } catch {
      return local;
    }
    if (server?.plan) {
      const cycle = normalizeIntentCycle(server.billing_cycle);
      const same = !!local && local.plan === server.plan && local.cycle === cycle;
      const next: PlanIntent = {
        ...(same ? local! : {}),
        plan: server.plan,
        cycle,
        source: server.source,
        chosen_at: server.chosen_at,
        ...(userId ? { user_id: userId } : {}),
      };
      if (isPlanIntentExpired(next.chosen_at)) {
        this.clear();
        return null;
      }
      this.write(next);
      return next;
    }
    if (local?.plan) {
      this.clear();
      return null;
    }
    return local;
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
   * Consumes the «open checkout on enter» flag. Returns its origin only once,
   * so the checkout opens a single time even if several callers (wizard
   * completion, admin layout after a reload) race for it; null otherwise.
   */
  consumeCheckoutOnEnter(): 'onboarding' | 'login' | null {
    const intent = this.read();
    if (!intent?.checkout_on_enter) return null;
    const { checkout_on_enter: _drop, checkout_from: from, ...rest } = intent;
    this.write(rest as PlanIntent);
    return from ?? 'onboarding';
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

  private currentUserId(): number | null {
    const id = Number(this.authFacade.getCurrentUser()?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  private bindToCurrentUser(): void {
    const userId = this.currentUserId();
    const intent = this.read();
    if (!intent || !userId || intent.user_id === userId) return;
    this.write({ ...intent, user_id: userId });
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
