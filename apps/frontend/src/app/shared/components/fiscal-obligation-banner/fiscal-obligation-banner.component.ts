import { Component, computed, effect, inject, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  FISCAL_AREA_LABELS,
  FiscalArea,
} from '../../../core/models/fiscal-status.model';
import { IconComponent } from '../icon/icon.component';
import { DismissibleBannerComponent } from '../dismissible-banner/dismissible-banner.component';
import {
  BannerDismissService,
  DAY_MS,
} from '../dismissible-banner/banner-dismiss.service';

export const FISCAL_BANNER_ID = 'fiscal-obligation';

/**
 * QUI-1286 (Rafael, 17-dic-2026): the legal obligation (invoicing required
 * by revenue) can be postponed at most 15 days and never hidden for good.
 */
export const FISCAL_CRITICAL_MAX_SNOOZE_MS = 15 * DAY_MS;

/**
 * "Don't show again" of the informative suggestions is definitive: it does
 * not depend on which areas are pending (only the critical notice re-shows).
 */
export const FISCAL_SUGGESTION_FOREVER_VERSION = 'suggestion';

/** Critical copy: an obligation, not a suggestion. */
export const FISCAL_CRITICAL_TITLE = 'Debes activar la facturación electrónica';
export const FISCAL_CRITICAL_DETAIL =
  'Tus ingresos superan el tope de UVT de la DIAN, así que la facturación electrónica es obligatoria. Actívala para evitar sanciones.';

/**
 * Fiscal activation notice for the admin layouts.
 *
 * Informative suggestions (e.g. "Nómina puede ayudarte a vender mejor") can
 * be postponed or hidden for good from the close modal. When electronic
 * invoicing is pending AND the detector reports revenue over the UVT
 * threshold, invoicing stops being a suggestion and becomes a legal
 * obligation: the banner is critical (warning tone, `role="alert"`, its own
 * "Debes activar…" copy), can be postponed at most 15 days and never hidden
 * for good. The snooze version is the set of pending areas (+ critical flag);
 * "No volver a mostrar" uses a stable version, so it is definitive.
 */
@Component({
  selector: 'app-fiscal-obligation-banner',
  standalone: true,
  imports: [CommonModule, RouterModule, IconComponent, DismissibleBannerComponent],
  template: `
    @if (visible()) {
      <app-dismissible-banner
        class="fiscal-banner"
        [bannerId]="bannerId"
        icon="receipt"
        closeLabel="Ocultar aviso fiscal"
        [version]="dismissVersion()"
        [title]="title()"
        [detail]="detail()"
        [tone]="critical() ? 'warning' : 'primary'"
        [role]="critical() ? 'alert' : 'status'"
        [allowForever]="!critical()"
        [maxSnoozeMs]="critical() ? criticalMaxSnoozeMs : null"
        [foreverVersion]="critical() ? null : suggestionForeverVersion"
      >
        @if (hasInvoicing()) {
          <a class="fiscal-banner__cta" [routerLink]="invoicingRoute()">
            Activar facturación electrónica
            <app-icon name="chevron-right" [size]="14" />
          </a>
          @if (otherAreas().length > 0) {
            <a
              class="fiscal-banner__cta fiscal-banner__cta--secondary"
              routerLink="/admin/fiscal/wizard"
              [queryParams]="{ areas: otherAreas().join(',') }"
            >
              Configurar otras áreas
            </a>
          }
        } @else {
          <a
            class="fiscal-banner__cta"
            routerLink="/admin/fiscal/wizard"
            [queryParams]="{ areas: pendingAreas().join(',') }"
          >
            Configurar
            <app-icon name="chevron-right" [size]="14" />
          </a>
        }
        @if (critical()) {
          <a
            bannerPrimary
            [routerLink]="invoicingRoute()"
            aria-label="Activar facturación electrónica"
          >
            Activar
          </a>
        }
      </app-dismissible-banner>
    }
  `,
  styles: [
    `
      .fiscal-banner__cta {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        min-height: 2.5rem;
        color: var(--vx-primary-text, var(--color-primary));
        font-weight: 600;
        font-size: 0.85rem;
        text-decoration: none;
        white-space: nowrap;
      }

      .fiscal-banner__cta--secondary {
        color: var(--color-text-secondary);
        font-weight: 500;
      }

      .fiscal-banner__cta:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }
    `,
  ],
})
export class FiscalObligationBannerComponent {
  private readonly authFacade = inject(AuthFacade);
  private readonly dismissals = inject(BannerDismissService);

  readonly bannerId = FISCAL_BANNER_ID;
  readonly criticalMaxSnoozeMs = FISCAL_CRITICAL_MAX_SNOOZE_MS;
  readonly suggestionForeverVersion = FISCAL_SUGGESTION_FOREVER_VERSION;

  readonly pendingAreas = this.authFacade.pendingFiscalObligations;

  readonly hasInvoicing = computed(() => this.pendingAreas().includes('invoicing'));
  /** Organización con fiscal_scope=STORE: la DIAN se gestiona por tienda. */
  readonly invoicingRoute = computed(() =>
    this.authFacade.selectedAppType() === 'ORG_ADMIN' &&
    this.authFacade.fiscalScope() === 'STORE'
      ? '/admin/invoicing/dian-config'
      : '/admin/invoicing/activation',
  );
  readonly otherAreas = computed(() =>
    this.pendingAreas().filter((area: FiscalArea) => area !== 'invoicing'),
  );

  readonly title = computed(() => {
    if (this.critical()) return FISCAL_CRITICAL_TITLE;
    const labels = this.areaLabels();
    if (labels.length === 1) {
      return `${labels[0]} puede ayudarte a vender mejor`;
    }
    return 'Activa el manejo fiscal cuando estés listo';
  });

  readonly detail = computed(() => {
    if (this.critical()) return FISCAL_CRITICAL_DETAIL;
    const labels = this.areaLabels();
    if (labels.length === 1 && this.pendingAreas()[0] === 'payroll') {
      return 'Detectamos empleados activos; puedes centralizar pagos, desprendibles y soportes sin bloquear tu operación.';
    }
    if (labels.length === 1 && this.pendingAreas()[0] === 'invoicing') {
      return 'Detectamos señales comerciales; puedes habilitar facturación electrónica para vender a empresas y ordenar tus soportes.';
    }
    return `Detectamos señales para ${labels.join(', ')}; la activación te ayuda con DIAN, IVA, soportes y cierres contables.`;
  });

  /**
   * Invoicing is a legal obligation (not a suggestion) once revenue passes
   * the UVT threshold: the notice cannot be silenced forever.
   */
  readonly critical = computed(
    () =>
      this.hasInvoicing() &&
      this.authFacade.fiscalStatus()?.invoicing?.detector_signals
        ?.revenue_over_uvt === true,
  );

  /** Per-obligation version: other areas or criticality re-show the banner. */
  readonly dismissVersion = computed(
    () =>
      [...this.pendingAreas()].sort().join(',') +
      (this.critical() ? ':critical' : ''),
  );

  readonly visible = computed(() => this.pendingAreas().length > 0);

  constructor() {
    // Legacy 7-day snooze stored in user_settings before the shared banner.
    // It is carried over as a regular snooze of the dismissal service, so it
    // expires reactively (the service's clock re-shows it without a reload).
    // Never applies to the critical (legal obligation) notice.
    effect(() => {
      const raw =
        this.authFacade.userSettings()?.config?.fiscal_banner_dismissed_until;
      if (!raw || this.critical() || this.pendingAreas().length === 0) return;
      const until = new Date(raw).getTime();
      const version = this.dismissVersion();
      untracked(() => {
        if (!Number.isFinite(until) || until <= Date.now()) return;
        if (this.dismissals.isDismissed(this.bannerId, version)) return;
        this.dismissals.snoozeUntil(this.bannerId, version, until);
      });
    });
  }

  private areaLabels(): string[] {
    return this.pendingAreas().map((area: FiscalArea) => FISCAL_AREA_LABELS[area]);
  }
}
