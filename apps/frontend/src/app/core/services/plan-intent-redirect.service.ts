import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { AuthFacade } from '../store/auth/auth.facade';
import { ConfigFacade } from '../store/config';
import { EnvironmentSwitchService } from './environment-switch.service';
import { PlanIntentService } from './plan-intent.service';
import { PlanIntentStoreChooser } from './plan-intent-store-chooser.service';
import { ToastService } from '../../shared/components/toast/toast.service';
import {
  IntentPlanRow,
  PARTNER_PANEL_SOON_NOTICE,
  isApiPlan,
  resolvePartnerPanelUrl,
  resolveIntendedPlan,
} from './plan-intent.util';
import { StoreSubscriptionService } from '../../private/modules/store/subscription/services/store-subscription.service';
import { PublicPlansService } from '../../public/pricing/services/public-plans.service';
import type { PlanIntentStoreOption } from '../../shared/components/plan-intent-store-chooser/plan-intent-store-chooser.component';

export type PurchaseOrigin = 'onboarding' | 'login';

/** Shown when the partner app cannot be opened; the session is closed. */
export const PARTNER_PANEL_SWITCH_FAILED =
  'No pudimos abrir tu panel de aliado. Inicia sesión de nuevo para entrar.';

/** Set by «Entrar al panel de aliado»; honored once the wizard completes. */
export const PARTNER_PANEL_ON_ENTER_KEY = 'vendix_partner_panel_on_enter';

export type PurchaseOutcome =
  | 'none'
  | 'already-active'
  | 'checkout'
  | 'plans-fallback'
  | 'cancelled'
  | 'partner-panel';

/**
 * S5/S8 — opens the purchase of the plan the visitor chose before signing up:
 * picks the store (asking when there are several), then sends the person to the
 * existing checkout page. Nothing here charges anything.
 */
@Injectable({ providedIn: 'root' })
export class PlanIntentRedirectService {
  private readonly router = inject(Router);
  private readonly planIntent = inject(PlanIntentService);
  private readonly envSwitch = inject(EnvironmentSwitchService);
  private readonly chooser = inject(PlanIntentStoreChooser);
  private readonly subscriptions = inject(StoreSubscriptionService);
  private readonly publicPlans = inject(PublicPlansService);
  private readonly authFacade = inject(AuthFacade);
  private readonly configFacade = inject(ConfigFacade);
  private readonly toast = inject(ToastService);


  /**
   * P2.3 — the API plan has no trial nor checkout here: the wizard completes
   * first and then the person goes to the partner panel (or sees that it is
   * coming soon). The chosen plan is forgotten so no checkout or reminder
   * fires for it.
   */
  requestPartnerPanelAfterOnboarding(): void {
    this.planIntent.clearEverywhere();
    try {
      sessionStorage.setItem(PARTNER_PANEL_ON_ENTER_KEY, '1');
    } catch {
      /* storage unavailable: nothing else to remember it with */
    }
  }

  /** Reads and clears the «open the partner panel» flag (survives a reload). */
  private consumePartnerPanelOnEnter(): boolean {
    try {
      if (sessionStorage.getItem(PARTNER_PANEL_ON_ENTER_KEY) !== '1') return false;
      sessionStorage.removeItem(PARTNER_PANEL_ON_ENTER_KEY);
      return true;
    } catch {
      return false;
    }
  }

  /** Goes to the configured partner panel, or tells it is coming soon. */
  async openPartnerPanel(
    url: string | null = resolvePartnerPanelUrl(),
  ): Promise<void> {
    if (!url) {
      this.toast.info(PARTNER_PANEL_SOON_NOTICE, undefined, 8000);
      return;
    }
    // K11 — the session still carries the environment of the sign-up
    // (ORG_ADMIN) and the page boots with the stored one: switch to the
    // partner app first, or the reload opens the organization panel.
    let switched = false;
    try {
      switched = await this.envSwitch.performEnvironmentSwitch('API_PARTNER_ADMIN');
    } catch {
      switched = false;
    }
    if (!switched) {
      // Fail closed: never leave a partner in the organization panel. The
      // login always opens the partner app for a partner account.
      this.toast.error(PARTNER_PANEL_SWITCH_FAILED);
      this.authFacade.logout();
      return;
    }
    // The partner panel is another app (API_PARTNER_ADMIN): its routes are
    // only built when the page boots with that environment, so a relative URL
    // also loads the page instead of navigating inside the current app.
    this.loadPage(url);
  }

  /** Full page load (seam for specs: `window.location` cannot be spied). */
  protected loadPage(url: string): void {
    window.location.assign(url);
  }

  /** Only the owner buys plans; staff must never get a checkout opened. */
  isOwner(user: any): boolean {
    const roles: string[] = Array.isArray(user?.roles) ? user.roles : [];
    return roles.some((r) => String(r).toLowerCase() === 'owner');
  }

  /** True when the owner already finished onboarding (so login may open checkout). */
  isOnboardingDone(user: any): boolean {
    return (
      user?.organizations?.onboarding === true ||
      user?.store?.organizations?.onboarding === true
    );
  }

  /**
   * After a login that did NOT land in onboarding. No-op without a plan
   * intent. The server copy is read first (the plan may have been chosen on
   * another device), and the checkout opens by itself only once per chosen
   * plan: after a decline or a closed checkout, later logins do not reopen it.
   */
  async openAfterLogin(user: any): Promise<PurchaseOutcome> {
    if (!this.isOwner(user)) return 'none';
    if (!this.isOnboardingDone(user)) return 'none';
    const intent = await this.planIntent.hydrateFromServer();
    if (!intent?.plan || intent.login_prompted) return 'none';
    return this.openPurchase('login');
  }

  /** After the onboarding environment switch (or a reminder link), when flagged. */
  async openAfterOnboarding(): Promise<PurchaseOutcome> {
    if (this.consumePartnerPanelOnEnter()) {
      await this.openPartnerPanel();
      return 'partner-panel';
    }
    const from = this.planIntent.consumeCheckoutOnEnter();
    if (!from) return 'none';
    return this.openPurchase(from);
  }

  /**
   * Reminder e-mail link (`/auth/login?plan=&cycle=`) opened with a session
   * already open: the login page is not shown, so the plan is captured here
   * and the checkout opens when the admin panel loads. Returns false when it
   * does not apply (no plan in the link, or not an owner).
   */
  resumeFromLink(params: { get(name: string): string | null } | null | undefined): boolean {
    if (!params?.get('plan')) return false;
    if (!this.isOwner(this.authFacade.getCurrentUser())) return false;
    this.planIntent.capture({
      plan: params.get('plan'),
      cycle: params.get('cycle'),
      checkoutOnEnter: true,
      checkoutFrom: 'login',
    });
    this.planIntent.syncToServer().subscribe();
    return true;
  }

  async openPurchase(from: PurchaseOrigin): Promise<PurchaseOutcome> {
    const intent = this.planIntent.read();
    if (!intent?.plan) return 'none';
    if (isApiPlan({ code: intent.plan })) return 'none';

    const environment = this.configFacade.getCurrentConfig()?.domainConfig?.environment;
    if (environment !== 'STORE_ADMIN' && environment !== 'ORG_ADMIN') return 'none';

    // 1. Which store (S8).
    const user = this.authFacade.getCurrentUser();
    const lastUsedId = user?.main_store_id ?? user?.store?.id ?? null;
    const currentSlug: string | null = environment === 'STORE_ADMIN' ? (user?.store?.slug ?? null) : null;
    const stores = await this.listStores(lastUsedId);
    if (stores === null) {
      // Never guess the store: a multi-store owner could pay for the wrong one.
      this.toast.error(
        'No pudimos cargar tus tiendas. Intenta de nuevo para comprar tu plan.',
      );
      return 'cancelled';
    }

    let targetSlug: string | null = currentSlug;
    if (stores.length > 1) {
      const picked = await this.chooser.choose(stores);
      if (!picked) return 'cancelled';
      targetSlug = picked.slug;
    } else if (stores.length === 1) {
      targetSlug = stores[0].slug;
    }
    if (!targetSlug) return 'none';

    if (targetSlug !== currentSlug || environment !== 'STORE_ADMIN') {
      try {
        const switched = await this.envSwitch.performEnvironmentSwitch('STORE_ADMIN', targetSlug);
        if (!switched) return 'cancelled';
      } catch {
        return 'cancelled';
      }
    }

    // 2. Resolve plan row + current subscription in that store.
    const [storePlans, publicPlans, current] = await Promise.all([
      this.loadStorePlans(),
      this.loadPublicPlans(),
      this.loadCurrent(),
    ]);

    const resolvedPublic = resolveIntendedPlan(publicPlans, intent);
    const row =
      (resolvedPublic &&
        storePlans.find((p) => String(p.id) === String(resolvedPublic.id))) ||
      resolveIntendedPlan(storePlans, intent);

    if (!row) {
      // Shown once per login too: an archived plan must not send the owner to
      // the catalog on every login for 7 days.
      if (from === 'login') {
        this.planIntent.capture({
          plan: intent.plan,
          cycle: intent.cycle,
          source: intent.source,
          loginPrompted: true,
        });
      }
      await this.router.navigate(['/admin/subscription/plans'], {
        queryParams: {
          plan: intent.plan,
          ...(intent.cycle ? { cycle: intent.cycle } : {}),
        },
      });
      return 'plans-fallback';
    }

    if (
      current?.state === 'active' &&
      (String(current.plan_id) === String(row.id) || current.plan_code === row.code)
    ) {
      this.notifyAlreadyActive();
      return 'already-active';
    }

    // The checkout must not reopen by itself after a reload, nor on the next
    // login once it was opened from one.
    this.planIntent.capture({
      plan: intent.plan,
      cycle: intent.cycle,
      source: intent.source,
      loginPrompted: from === 'login' || !!intent.login_prompted,
    });
    await this.router.navigate(['/admin/subscription/checkout', String(row.id)], {
      queryParams: { from },
    });
    return 'checkout';
  }

  /**
   * P6 = A — the store already has the remembered plan: say so with a button to
   * the panel, and forget the plan (no checkout, no reminder for it).
   */
  private notifyAlreadyActive(): void {
    this.planIntent.clearEverywhere();
    this.toast.show({
      title: 'Ya tienes este plan',
      description: 'Tu tienda ya tiene activo el plan que elegiste.',
      variant: 'info',
      duration: 10000,
      action: {
        label: 'Ir al panel',
        onClick: () => {
          void this.router.navigate(['/admin/dashboard']);
        },
      },
    });
  }

  /** Stores of the organization, last used first; null when they cannot be listed. */
  private async listStores(lastUsedId: number | null): Promise<PlanIntentStoreOption[] | null> {
    try {
      const list = (await firstValueFrom(this.planIntent.listPurchaseStores())) ?? [];
      const mapped = list.map((s) => ({ id: s.id, name: s.name, slug: s.slug }));
      return [...mapped].sort(
        (a, b) => Number(b.id === lastUsedId) - Number(a.id === lastUsedId),
      );
    } catch {
      return null;
    }
  }

  private async loadStorePlans(): Promise<IntentPlanRow[]> {
    try {
      const res = await firstValueFrom(this.subscriptions.getPlans());
      return (res?.data ?? []) as unknown as IntentPlanRow[];
    } catch {
      return [];
    }
  }

  private async loadPublicPlans(): Promise<IntentPlanRow[]> {
    try {
      const res = await firstValueFrom(this.publicPlans.list$);
      return (res?.data ?? []) as unknown as IntentPlanRow[];
    } catch {
      return [];
    }
  }

  private async loadCurrent(): Promise<{ state?: string; plan_id?: string | number; plan_code?: string } | null> {
    try {
      const res = await firstValueFrom(this.subscriptions.getCurrent());
      return (res?.data as any) ?? null;
    } catch {
      return null;
    }
  }
}
