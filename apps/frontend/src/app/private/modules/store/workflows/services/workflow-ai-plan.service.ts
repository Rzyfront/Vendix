import { Injectable, computed, inject } from '@angular/core';
import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../../../core/services/plan-paywall.service';
import { ToastService } from '../../../../../shared/components/index';

/**
 * Plan switch «Flujos automatizados impulsados con IA» (AI nodes and Vex in
 * the flow editor) for the flow screens; Vex in the flow editor also needs
 * «Vex en los editores de diseño» (`vex_editor_enabled`, QUI-1094). It only
 * delegates on QUI-1092: the value comes from the access gate
 * (`plan.switches.ai_workflow_nodes_enabled` through
 * `AccessGateService.planSwitch`) and the paywall from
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
   * QUI-1094: «Diseñar con Vex» in the flow editor needs the AI nodes switch
   * AND «Vex en los editores de diseño» (`vex_editor_enabled`). Same rule as
   * the backend (`VEX_FLOW_DESIGN_PLAN_FEATURES`): only an explicit `false`
   * locks.
   */
  readonly vexDesignEnabled = computed(
    () =>
      this.aiNodesEnabled() &&
      this.accessGate.planSwitch('vex_editor_enabled') !== false,
  );

  /** Hint of the «Diseñar con Vex» button: why it is locked, if it is. */
  readonly vexDesignHint = computed(() => {
    if (!this.aiNodesEnabled()) return 'Disponible en los planes con IA Business';
    if (!this.vexDesignEnabled()) {
      return 'Tu plan no incluye Vex en los editores de diseño';
    }
    return 'Diseña el flujo conversando con Vex';
  });

  /**
   * Gate of an AI node: true when it can be used; otherwise opens the upgrade
   * paywall with the plans that include it.
   */
  allowAiNode(): boolean {
    return this.paywall.requireFeature('ai_workflow_nodes');
  }

  /**
   * Gate of «Diseñar con Vex»: the AI nodes paywall first (IA Business, as
   * before), then the «Vex en los editores de diseño» one.
   */
  allowVexDesign(): boolean {
    return (
      this.paywall.requireFeature('ai_workflow_nodes') &&
      this.paywall.requireFeature('vex_editor')
    );
  }

  /**
   * Paywall after a plan 403 of «Diseñar con Vex» (API or SSE): the one of
   * the switch that is off. If the panel still reads both as on (stale access
   * gate), a short notice instead.
   */
  openVexDesignPaywall(): void {
    if (!this.allowVexDesign()) return;
    this.toast.info(
      'Tu plan no incluye Vex en el editor de flujos. Revisa los planes para activarlo.',
    );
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
