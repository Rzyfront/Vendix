import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { environment } from '../../../../../../environments/environment';
import { CurrentPlan, PlanOffer } from '../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { ToastService } from '../../../../../shared/components/index';

/** `GET /store/workflows/ai-plan` (QUI-1094). */
export interface WorkflowAiPlanCapabilities {
  /**
   * Plan switch «Flujos Automatizados impulsados con IA»: governs the AI
   * nodes and Vex in the flow editor.
   */
  ai_workflow_nodes_enabled: boolean;
  current_plan: CurrentPlan | null;
  required_plans: PlanOffer[];
  upgrade_url: string;
}

/** Paywall key of «Nodos de IA en flujos» (same as the backend 403). */
export const AI_WORKFLOW_NODES_MODULE = 'ai_workflow_nodes';

/**
 * Plan switch «Nodos de IA en flujos» for the flow screens. Loaded once per
 * session; while unknown (or when the request fails) the UI lets the person
 * try and the backend has the last word (403 → paywall by the interceptor).
 */
@Injectable({ providedIn: 'root' })
export class WorkflowAiPlanService {
  private readonly http = inject(HttpClient);
  private readonly paywall = inject(PlanPaywallService);
  private readonly toast = inject(ToastService);

  readonly capabilities = signal<WorkflowAiPlanCapabilities | null>(null);
  /** False only when the backend said the plan lacks the switch. */
  readonly aiNodesEnabled = computed(
    () => this.capabilities()?.ai_workflow_nodes_enabled !== false,
  );
  private loading = false;

  ensureLoaded(): void {
    if (this.capabilities() || this.loading) return;
    this.loading = true;
    this.http
      .get<{ data: WorkflowAiPlanCapabilities }>(`${environment.apiUrl}/store/workflows/ai-plan`)
      .subscribe({
        next: (res) => {
          this.loading = false;
          this.capabilities.set(res?.data ?? null);
        },
        error: () => {
          this.loading = false;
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
}
