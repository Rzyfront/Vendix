import { Injectable, computed, inject } from '@angular/core';
import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { ToastService } from '../../../../../shared/components/index';

/**
 * Plan switch «Flujos automatizados impulsados con IA» (AI nodes and Vex in
 * the flow editor) for the flow screens. It only delegates on QUI-1092: the
 * value comes from the access gate (`plan.switches.ai_workflow_nodes_enabled`
 * through `AccessGateService.planSwitch`) and the paywall from
 * `PlanPaywallService`. Values are true | false | null: only an explicit
 * `false` locks; trial and exclusive-access plans read `null` and may use
 * AI nodes. The backend has the last word (403 → paywall by the interceptor).
 */
@Injectable({ providedIn: 'root' })
export class WorkflowAiPlanService {
  private readonly accessGate = inject(AccessGateService);
  private readonly paywall = inject(PlanPaywallService);
  private readonly toast = inject(ToastService);

  /** False only when the plan in force has the switch explicitly off. */
  readonly aiNodesEnabled = computed(
    () => this.accessGate.planSwitch('ai_workflow_nodes_enabled') !== false,
  );

  /**
   * Gate of an AI node: true when it can be used; otherwise opens the upgrade
   * paywall with the plans that include it.
   */
  allowAiNode(): boolean {
    return this.paywall.requireFeature('ai_workflow_nodes');
  }

  /**
   * Upgrade paywall for a flow the backend reported as locked. If the panel
   * still reads the switch as on (stale access gate), a short notice instead.
   */
  openPaywall(): void {
    if (!this.paywall.requireFeature('ai_workflow_nodes')) return;
    this.toast.info(
      'Tu plan no incluye los flujos automatizados impulsados con IA. Revisa los planes para activarlos.',
    );
  }
}
