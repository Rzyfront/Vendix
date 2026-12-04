import { Component, Injector, computed, inject, input } from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { AlertBannerComponent } from '../alert-banner/alert-banner.component';
import { ButtonComponent } from '../button/button.component';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { PlanPaywallService } from '../../../core/services/plan-paywall.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  FiscalArea,
  FiscalStatusBlock,
  canManageFiscal,
  completedFiscalSteps,
} from '../../../core/models/fiscal-status.model';
import type { PlanSwitchKey } from '../../constants/plan-modules';

/** Module families that carry a fixed plan notice (S4). */
export type FiscalNoticeFamily =
  | 'invoicing'
  | 'support_document'
  | 'received_documents'
  | 'payroll'
  | 'auto_accounting'
  | 'pos';

interface NoticeCopy {
  /** Rafael's literal title (B7, B8), never reworded. */
  title: string;
  /** Empty = the notice is the title alone (received documents, P-F4.3 A). */
  body: string;
  /** Heading of the consolidated view, after the store names (F6-P1 A). */
  storesVerb?: string;
  /** Neutral line closing the body (DT-82; P-F4.1 A for payroll). */
  neutralLine: string | null;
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

/**
 * P-F4.1 A: the DT-82 neutral line with the payroll words (the obligation in
 * Nómina is the electronic payroll, not invoicing).
 */
export const FISCAL_NOTICE_PAYROLL_NEUTRAL_LINE =
  'Si estás obligado a la nómina electrónica, necesitas transmitirla con un plan que la incluya o con tu proveedor actual.';

export const FISCAL_NOTICE_COPY: Readonly<Record<FiscalNoticeFamily, NoticeCopy>> = {
  invoicing: {
    title: 'No puedes emitir facturas porque tu plan no tiene facturación electrónica',
    body: 'Puedes configurar todo y dejar tus facturas en borrador. Para emitirlas a la DIAN, mejora tu plan.',
    storesVerb: 'no pueden emitir porque su plan no tiene facturación electrónica',
    neutralLine: FISCAL_NOTICE_NEUTRAL_LINE,
    switchKey: 'electronic_emission_enabled',
  },
  support_document: {
    title: 'No puedes emitir documentos soporte porque tu plan no tiene facturación electrónica',
    body: 'Puedes registrar tus compras y dejar todo configurado. Para emitirlos a la DIAN, mejora tu plan.',
    storesVerb: 'no pueden emitir documentos soporte porque su plan no tiene facturación electrónica',
    neutralLine: FISCAL_NOTICE_NEUTRAL_LINE,
    switchKey: 'electronic_emission_enabled',
  },
  // P-F4.3 A: receiving is not issuing; only what the plan stops (R10 · DT-72).
  received_documents: {
    title: FISCAL_NOTICE_DIAN_EVENTS_LINE,
    body: '',
    neutralLine: null,
    switchKey: 'electronic_emission_enabled',
  },
  payroll: {
    title: 'No puedes transmitir la nómina electrónica porque tu plan no la incluye',
    body: 'Puedes registrar empleados y liquidar la nómina. Para transmitirla a la DIAN, mejora tu plan.',
    storesVerb: 'no pueden transmitir la nómina electrónica porque su plan no la incluye',
    neutralLine: FISCAL_NOTICE_PAYROLL_NEUTRAL_LINE,
    switchKey: 'electronic_emission_enabled',
  },
  auto_accounting: {
    title:
      'Vendix puede generar registros contables automáticos, pero tu plan no tiene esta funcionalidad',
    body: 'Puedes registrar tus asientos a mano. Para que se generen solos, mejora tu plan.',
    storesVerb: 'no generan registros contables automáticos porque su plan no tiene esta funcionalidad',
    neutralLine: null,
    switchKey: 'auto_accounting_enabled',
  },
  // POS checkout, only with the POS electronic document configured (S4).
  pos: {
    title: 'Tu plan no tiene facturación electrónica',
    body: 'Tus ventas se registran normal, pero sin documento electrónico.',
    neutralLine: FISCAL_NOTICE_NEUTRAL_LINE,
    switchKey: 'electronic_emission_enabled',
  },
};

/** What the setup band (`kind: 'setup'`) is about: a fiscal area, taxes or all. */
export type FiscalSetupArea = FiscalArea | 'taxes' | 'fiscal';

interface SetupCopy {
  heading: string;
  body: string;
  /** Shown instead of the action to whom cannot manage the fiscal setup. */
  askAdmin: string;
  action: string;
}

const SETUP_BODY = 'Te guiamos paso a paso. Puedes usar el módulo mientras tanto.';
const SETUP_ACTION = 'Empezar configuración asistida';

/**
 * F4-R7, F4-R8 (R7, R8 · DT-66). `fiscal` keeps the F3 band of Operación
 * fiscal word for word (F4 only moves it into this component).
 */
export const FISCAL_SETUP_COPY: Readonly<Record<FiscalSetupArea, SetupCopy>> = {
  invoicing: {
    heading: 'Aún no has configurado la facturación electrónica',
    body: SETUP_BODY,
    askAdmin: 'La facturación electrónica aún no está configurada. Pídele al administrador que la configure.',
    action: SETUP_ACTION,
  },
  accounting: {
    heading: 'Aún no has configurado la contabilidad',
    body: SETUP_BODY,
    askAdmin: 'La contabilidad aún no está configurada. Pídele al administrador que la configure.',
    action: SETUP_ACTION,
  },
  payroll: {
    heading: 'Aún no has configurado la nómina',
    body: SETUP_BODY,
    askAdmin: 'La nómina aún no está configurada. Pídele al administrador que la configure.',
    action: SETUP_ACTION,
  },
  taxes: {
    heading: 'Aún no has configurado los impuestos',
    body: SETUP_BODY,
    askAdmin: 'Los impuestos aún no están configurados. Pídele al administrador que los configure.',
    action: SETUP_ACTION,
  },
  fiscal: {
    heading: 'Tu configuración fiscal está pendiente',
    body:
      'Puedes entrar y revisar todos los módulos. Para emitir documentos electrónicos y llevar la contabilidad automática, completa la configuración fiscal.',
    askAdmin: 'Pídele al propietario de la tienda que la complete.',
    action: 'Abrir el asistente fiscal',
  },
};

const READY_STATES = new Set(['ACTIVE', 'LOCKED']);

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
  imports: [AlertBannerComponent, ButtonComponent, RouterLink],
  // The host takes no box: with nothing painted it adds no gap to the shell
  // (F4-R3, «ni contenedor vacío»).
  host: { style: 'display: contents' },
  template: `
    @if (visible()) {
      <div class="px-2 pb-2 md:px-4" data-testid="fiscal-module-notice">
        <app-alert-banner variant="warning" icon="lock" [heading]="heading()">
          <span class="flex flex-col gap-1">
            @if (storeLine(); as line) {
              <span data-testid="fiscal-module-notice-store">{{ line }}</span>
            }
            @if (copy().body) {
              <span>{{ copy().body }}</span>
            }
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
    @if (setupVisible()) {
      <!-- DT-66: light band, no modal, no way to dismiss it. -->
      <div class="px-2 pb-2 md:px-4" data-testid="fiscal-setup-band">
        <app-alert-banner
          variant="info"
          tone="token"
          [icon]="area() === 'fiscal' ? 'list-checks' : 'zap'"
          [heading]="setupCopy().heading"
        >
          @if (canManage()) {
            {{ setupCopy().body }}
            <div bannerActions class="mt-2">
              <a
                class="text-sm font-semibold underline"
                routerLink="/admin/fiscal/wizard"
                data-testid="fiscal-setup-band-start"
              >
                {{ setupCopy().action }}
              </a>
            </div>
          } @else if (area() === 'fiscal') {
            {{ setupCopy().body }} {{ setupCopy().askAdmin }}
          } @else {
            {{ setupCopy().askAdmin }}
          }
        </app-alert-banner>
      </div>
    }
  `,
})
export class FiscalModuleNoticeComponent {
  private readonly accessGate = inject(AccessGateService);
  private readonly paywall = inject(PlanPaywallService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  /**
   * Session, read only by the setup band: the plan notice never needs it, so
   * its consumers (organization panel, POS) do not have to provide it.
   */
  private get authFacade(): AuthFacade {
    return this.injector.get(AuthFacade);
  }

  readonly kind = input.required<'plan' | 'setup'>();
  /** Plan family (`kind: 'plan'` only). */
  readonly family = input<FiscalNoticeFamily>('invoicing');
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
  /** Setup band: what the module needs configured (`kind: 'setup'`). */
  readonly area = input<FiscalSetupArea | null>(null);
  /**
   * Setup band override (organization panel): fiscal status of the entity or
   * of the chosen store; `undefined` reads the session status.
   */
  readonly status = input<FiscalStatusBlock | null | undefined>(undefined);
  /** Pending items of the active area; filled by F5b, unused in F4. */
  readonly pending = input<readonly string[]>([]);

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
    const verb = this.copy().storesVerb;
    if (this.consolidated() && names.length && verb) {
      return `${joinStoreNames(names)} ${verb}`;
    }
    return this.copy().title;
  });

  readonly storeLine = computed(() => {
    const names = this.stores();
    return !this.consolidated() && names.length === 1 ? `Tienda: ${names[0]}` : null;
  });

  readonly extraLines = computed(() => {
    const lines: string[] = [];
    const neutral = this.copy().neutralLine;
    if (neutral) lines.push(neutral);
    if (this.includesDianEvents() && this.copy().title !== FISCAL_NOTICE_DIAN_EVENTS_LINE) {
      lines.push(FISCAL_NOTICE_DIAN_EVENTS_LINE);
    }
    return lines;
  });

  readonly setupCopy = computed(() => FISCAL_SETUP_COPY[this.area() ?? 'fiscal']);

  /** Who may open the wizard sees the action; the rest are told whom to ask. */
  readonly canManage = computed<boolean>(
    () => this.authFacade.isOwner() || canManageFiscal(this.authFacade),
  );

  private readonly statusBlock = computed<FiscalStatusBlock | null>(() => {
    const override = this.status();
    if (override !== undefined) return override;
    return (this.authFacade.fiscalStatus() as FiscalStatusBlock | null) ?? null;
  });

  private readonly readyAreas = computed<FiscalArea[]>(() => {
    const status = this.statusBlock();
    const fromStatus = status
      ? (Object.keys(status) as FiscalArea[]).filter((area) =>
          READY_STATES.has(status[area]?.state ?? ''),
        )
      : [];
    if (this.status() !== undefined) return fromStatus;
    const session = this.authFacade.activeFiscalAreas() ?? [];
    return Array.from(new Set([...fromStatus, ...session]));
  });

  /**
   * F4-R7: shown while the module's area is not ACTIVE/LOCKED (taxes: while
   * the `default_taxes` step is not done). An unloaded status paints nothing,
   * except Operación fiscal, which keeps the F3 rule (unloaded = pending).
   */
  readonly setupVisible = computed<boolean>(() => {
    const area = this.area();
    if (this.kind() !== 'setup' || !area) return false;
    const ready = this.readyAreas();
    const status = this.statusBlock();
    if (area === 'fiscal') return ready.length === 0;
    if (!status) return false;
    if (area === 'taxes') return !completedFiscalSteps(status, ready).has('default_taxes');
    return !ready.includes(area);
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
