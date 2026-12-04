import { Component, computed, inject, input } from '@angular/core';
import { Router } from '@angular/router';

import { AlertBannerComponent } from '../alert-banner/alert-banner.component';
import { ButtonComponent } from '../button/button.component';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../core/services/plan-paywall.service';
import type { PlanSwitchKey } from '../../constants/plan-modules';

/** Module families that carry a fixed plan notice (S4). */
export type FiscalNoticeFamily =
  | 'invoicing'
  | 'support_document'
  | 'payroll'
  | 'auto_accounting';

interface NoticeCopy {
  /** Rafael's literal title (B7, B8), never reworded. */
  title: string;
  body: string;
  /** Heading of the consolidated view, after the store names (F6-P1 A). */
  storesVerb: string;
  switchKey: PlanSwitchKey;
}

/**
 * DT-82 (Q45 = A): neutral line of every emission notice, the same in
 * invoicing, support documents and payroll.
 */
export const FISCAL_NOTICE_NEUTRAL_LINE =
  'Si estás obligado a facturar electrónicamente, necesitas emitirlo con un plan que lo incluya o con tu proveedor actual.';

/**
 * R11 (Q46 = B · DT-72): everything that reaches the DIAN asks for the plan,
 * including accepting or rejecting documents already issued.
 */
export const FISCAL_NOTICE_DIAN_EVENTS_LINE =
  'Aceptar o rechazar ante la DIAN documentos ya emitidos también necesita un plan con facturación electrónica.';

export const FISCAL_NOTICE_COPY: Readonly<Record<FiscalNoticeFamily, NoticeCopy>> = {
  invoicing: {
    title: 'No puedes emitir facturas porque tu plan no tiene facturación electrónica',
    body: 'Puedes configurar todo y dejar tus facturas en borrador. Para emitirlas a la DIAN, mejora tu plan.',
    storesVerb: 'no pueden emitir porque su plan no tiene facturación electrónica',
    switchKey: 'electronic_emission_enabled',
  },
  support_document: {
    title: 'No puedes emitir documentos soporte porque tu plan no tiene facturación electrónica',
    body: 'Puedes registrar tus compras y dejar todo configurado. Para emitirlos a la DIAN, mejora tu plan.',
    storesVerb: 'no pueden emitir documentos soporte porque su plan no tiene facturación electrónica',
    switchKey: 'electronic_emission_enabled',
  },
  payroll: {
    title: 'No puedes transmitir la nómina electrónica porque tu plan no la incluye',
    body: 'Puedes registrar empleados y liquidar la nómina. Para transmitirla a la DIAN, mejora tu plan.',
    storesVerb: 'no pueden transmitir la nómina electrónica porque su plan no la incluye',
    switchKey: 'electronic_emission_enabled',
  },
  auto_accounting: {
    title:
      'Vendix puede generar registros contables automáticos, pero tu plan no tiene esta funcionalidad',
    body: 'Puedes registrar tus asientos a mano. Para que se generen solos, mejora tu plan.',
    storesVerb: 'no generan registros contables automáticos porque su plan no tiene esta funcionalidad',
    switchKey: 'auto_accounting_enabled',
  },
};

/** «Norte», «Norte y Sur», «Norte, Centro y Sur». */
export function joinStoreNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
}

/**
 * S4 fixed plan notice (`kind: 'plan'`). Painted only when the plan switch of
 * its family is `false`; `true` and `null` (undefined, not loaded) paint
 * nothing (R5, B9). It cannot be dismissed.
 *
 * Store panel: the switch comes from `AccessGateService` (plan in force).
 * Organization panel (F6, R9 · DT-73): the shell passes `enabled` with the
 * plan of the store chosen in its establishment selector and names it in
 * `stores`; with «Todos (consolidado)» it passes `consolidated` and the
 * stores whose plan lacks the switch (F6-P1 A). Never an internal id.
 */
@Component({
  selector: 'app-fiscal-module-notice',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent],
  template: `
    @if (visible()) {
      <div class="px-2 pb-2 md:px-4" data-testid="fiscal-module-notice">
        <app-alert-banner variant="warning" icon="lock" [heading]="heading()">
          <span class="flex flex-col gap-1">
            @if (storeLine(); as line) {
              <span data-testid="fiscal-module-notice-store">{{ line }}</span>
            }
            <span>{{ copy().body }}</span>
            @for (line of extraLines(); track line) {
              <span>{{ line }}</span>
            }
          </span>
          <app-button
            bannerActions
            variant="primary"
            size="sm"
            data-testid="fiscal-module-notice-upgrade"
            (clicked)="upgrade()"
          >
            Ver planes y mejorar
          </app-button>
        </app-alert-banner>
      </div>
    }
  `,
})
export class FiscalModuleNoticeComponent {
  private readonly accessGate = inject(AccessGateService);
  private readonly paywall = inject(PlanPaywallService);
  private readonly router = inject(Router);

  readonly kind = input.required<'plan'>();
  readonly family = input.required<FiscalNoticeFamily>();
  /** Switch override (organization panel); `undefined` reads the plan in force. */
  readonly enabled = input<boolean | null | undefined>(undefined);
  /** Store names the notice applies to (organization panel). */
  readonly stores = input<readonly string[]>([]);
  /** «Todos (consolidado)»: one notice naming every store without the switch. */
  readonly consolidated = input(false);
  /** Where «Ver planes y mejorar» goes; `null` = the plan paywall route. */
  readonly upgradeRoute = input<string | null>(null);
  /** Adds the R11 line on DIAN events (received documents). */
  readonly includesDianEvents = input(false);

  readonly copy = computed(() => FISCAL_NOTICE_COPY[this.family()]);

  readonly switchValue = computed<boolean | null>(() => {
    const override = this.enabled();
    if (override !== undefined) return override;
    return this.accessGate.planSwitch(this.copy().switchKey);
  });

  readonly visible = computed(
    () => this.kind() === 'plan' && this.switchValue() === false,
  );

  readonly heading = computed(() => {
    const names = this.stores();
    if (this.consolidated() && names.length) {
      return `${joinStoreNames(names)} ${this.copy().storesVerb}`;
    }
    return this.copy().title;
  });

  readonly storeLine = computed(() => {
    const names = this.stores();
    return !this.consolidated() && names.length === 1 ? `Tienda: ${names[0]}` : null;
  });

  readonly extraLines = computed(() => {
    const lines: string[] = [];
    if (this.copy().switchKey === 'electronic_emission_enabled') {
      lines.push(FISCAL_NOTICE_NEUTRAL_LINE);
    }
    if (this.includesDianEvents()) lines.push(FISCAL_NOTICE_DIAN_EVENTS_LINE);
    return lines;
  });

  upgrade(): void {
    const route = this.upgradeRoute();
    if (route) {
      void this.router.navigateByUrl(route);
      return;
    }
    this.paywall.goToPlans();
  }
}
