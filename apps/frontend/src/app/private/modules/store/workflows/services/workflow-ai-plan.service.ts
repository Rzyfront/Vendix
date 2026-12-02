import { HttpClient } from '@angular/common/http';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router } from '@angular/router';
import { filter } from 'rxjs';
import { environment } from '../../../../../../environments/environment';
import { CurrentPlan, PlanOffer } from '../../../../../core/services/access-gate.service';
import { PLAN_CATALOG_ROUTE } from '../../../../../core/services/menu-filter.service';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/index';

/** `GET /store/workflows/ai-plan` (QUI-1094). */
export interface WorkflowAiPlanCapabilities {
  /**
   * Plan switch «Flujos Automatizados impulsados con IA»: governs the AI
   * nodes and Vex in the flow editor. `null` = unknown (allowed): only
   * `false` blocks.
   */
  ai_workflow_nodes_enabled: boolean | null;
  current_plan: CurrentPlan | null;
  required_plans: PlanOffer[];
  upgrade_url: string;
}

/** Paywall key of «Nodos de IA en flujos» (same as the backend 403). */
export const AI_WORKFLOW_NODES_MODULE = 'ai_workflow_nodes';

/** Subscription screens (plan catalog, checkout, payment): leaving them may change the plan. */
const SUBSCRIPTION_ROUTE_PREFIX = PLAN_CATALOG_ROUTE.replace(/\/plans$/, '');

/**
 * Plan switch «Nodos de IA en flujos» for the flow screens. Loaded once per
 * store; while unknown (or when the request fails, or the backend answers
 * `null`) the UI lets the person try and the backend has the last word (403 →
 * paywall by the interceptor). Only an explicit `false` locks.
 *
 * The cache is dropped when the active store changes and when the person
 * comes back from the subscription screens (paywall → plans → checkout), so
 * an upgrade shows up without reloading the app.
 */
@Injectable({ providedIn: 'root' })
export class WorkflowAiPlanService {
  private readonly http = inject(HttpClient);
  private readonly paywall = inject(PlanPaywallService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);

  private readonly loaded = signal<{
    storeId: number | null;
    caps: WorkflowAiPlanCapabilities | null;
  } | null>(null);
  /** Capabilities of the ACTIVE store; null while unknown. */
  readonly capabilities = computed(() => {
    const entry = this.loaded();
    return entry && entry.storeId === this.storeId() ? entry.caps : null;
  });
  /** False only when the backend said the plan lacks the switch. */
  readonly aiNodesEnabled = computed(
    () => this.capabilities()?.ai_workflow_nodes_enabled !== false,
  );
  private loadingStoreId: number | null | undefined = undefined;
  private inSubscription = false;

  constructor() {
    inject(Router)
      .events.pipe(
        filter((e): e is NavigationEnd => e instanceof NavigationEnd),
        takeUntilDestroyed(inject(DestroyRef)),
      )
      .subscribe((e) => {
        const inside = (e.urlAfterRedirects || e.url).startsWith(SUBSCRIPTION_ROUTE_PREFIX);
        if (this.inSubscription && !inside) this.invalidate();
        this.inSubscription = inside;
      });
  }

  /** Drops the cached capabilities; the next `ensureLoaded()` refetches. */
  invalidate(): void {
    this.loaded.set(null);
    this.loadingStoreId = undefined;
  }

  ensureLoaded(): void {
    const storeId = this.storeId();
    const entry = this.loaded();
    if (entry && entry.storeId === storeId) return;
    if (this.loadingStoreId === storeId) return;
    this.loadingStoreId = storeId;
    this.http
      .get<{ data: WorkflowAiPlanCapabilities }>(`${environment.apiUrl}/store/workflows/ai-plan`)
      .subscribe({
        next: (res) => {
          if (this.loadingStoreId !== storeId) return;
          this.loadingStoreId = undefined;
          this.loaded.set({ storeId, caps: res?.data ?? null });
        },
        error: () => {
          if (this.loadingStoreId === storeId) this.loadingStoreId = undefined;
        },
      });
  }

  /**
   * Gate of an AI node: true when it can be used; otherwise opens the IA
   * Business paywall (or a short notice when it was already shown).
   */
  allowAiNode(): boolean {
    if (this.aiNodesEnabled()) return true;
    this.openPaywall();
    return false;
  }

  openPaywall(): void {
    const caps = this.capabilities();
    const details = {
      module: AI_WORKFLOW_NODES_MODULE,
      current_plan: caps?.current_plan ?? null,
      required_plans: caps?.required_plans ?? [],
      upgrade_url: caps?.upgrade_url,
    };
    if (this.paywall.showFromApi(details)) return;
    const plans = [...new Set((caps?.required_plans ?? []).map((p) => p.name))];
    this.toast.info(
      `Los nodos de IA en flujos no están incluidos en tu plan${
        plans.length ? `. Disponibles en: ${plans.join(' · ')}` : ''
      }.`,
    );
  }

  private storeId(): number | null {
    const store = this.auth.userStore() as { id?: number } | null;
    return typeof store?.id === 'number' ? store.id : null;
  }
}
