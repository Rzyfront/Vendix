import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import { FiscalConfigChecklist } from '../../../../fiscal-operations/interfaces/fiscal-operations.interface';
import {
  FISCAL_AREAS,
  FiscalStatusBlock,
  FiscalWizardStepId,
} from '../../../../../../core/models/fiscal-status.model';
import { BannerDismissService } from '../../../../../../shared/components/dismissible-banner/banner-dismiss.service';
import {
  BannerDismissChoice,
  BannerDismissModalComponent,
} from '../../../../../../shared/components/dismissible-banner/banner-dismiss-modal.component';

/** Same permission as `GET /store/fiscal/config-checklist`. */
export const FISCAL_SETUP_BANNER_PERMISSION = 'store:fiscal:dashboard:read';
/** Operación fiscal dashboard: where every missing piece is detailed. */
export const FISCAL_SETUP_BANNER_ROUTE = '/admin/fiscal/dashboard';
/** Main-dashboard rule: one line, 30-40 px. */
export const FISCAL_SETUP_BANNER_HEIGHT_PX = 36;
/** `BannerDismissService` id (per user and store). */
export const FISCAL_SETUP_BANNER_ID = 'fiscal-setup';

/** Wizard steps that mean an area (invoicing, accounting, payroll, taxes) was configured. */
const AREA_STEPS: readonly FiscalWizardStepId[] = [
  'dian_config',
  'puc',
  'accounting_period',
  'default_taxes',
  'accounting_mappings',
  'payroll_config',
];

/**
 * QUI-1286 · The store already started the fiscal wizard: some fiscal area
 * left INACTIVE, or the wizard completed the step of an area (electronic
 * invoicing, accounting, payroll or taxes).
 */
export function hasStartedFiscalAreas(status: FiscalStatusBlock | null | undefined): boolean {
  if (!status) return false;
  return FISCAL_AREAS.some((area) => {
    const block = status[area];
    if (!block) return false;
    if (block.state && block.state !== 'INACTIVE') return true;
    return (block.wizard?.completed_steps ?? []).some((step) => AREA_STEPS.includes(step));
  });
}

/**
 * One-line fiscal setup notice for the store home dashboard.
 *
 * Product rule (Rafael, 2026-12-08): the home dashboard never hosts invasive
 * indicators or cards. At most a single-line banner (30-40 px) that links to
 * the module holding the details. This banner replaces the old
 * "Estado de tu configuración fiscal" card: it only says something is missing
 * and sends the user to Operación fiscal, which lists every pending piece.
 *
 * Reads the same `config-checklist` as Operación fiscal. Shown only while some
 * item is incomplete, to whoever can read the fiscal dashboard of a store
 * that owns its fiscal scope. A load error hides it.
 *
 * QUI-1286: only for stores that ALREADY started the fiscal wizard (fiscal
 * identity loaded + at least one area configured); a store that never started
 * it does not see it. The X opens the shared "¿Cuándo quieres que te lo
 * recordemos?" modal (remind later / "No volver a mostrar").
 */
@Component({
  selector: 'app-fiscal-setup-banner',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, RouterLink, BannerDismissModalComponent],
  template: `
    @if (visible()) {
      <div
        class="box-border flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-lg border border-warning bg-warning-light px-3 text-xs text-text-primary"
        [style.height.px]="heightPx"
        role="status"
        data-testid="fiscal-setup-banner"
      >
        <app-icon name="alert-circle" [size]="14" class="shrink-0 text-warning" />
        <span class="min-w-0 flex-1 truncate" data-testid="fiscal-setup-banner-text">
          {{ text() }}
        </span>
        <a
          class="inline-flex shrink-0 items-center gap-0.5 font-semibold text-[var(--color-primary)] hover:underline"
          [routerLink]="route"
          aria-label="Revisar la configuración fiscal en Operación fiscal"
          data-testid="fiscal-setup-banner-link"
        >
          Revisar
          <app-icon name="chevron-right" [size]="14" />
        </a>
        <button
          type="button"
          class="-mr-2 inline-flex h-full w-9 shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-text-secondary"
          aria-haspopup="dialog"
          aria-label="Ocultar aviso de configuración fiscal"
          title="Ocultar: elige cuándo recordártelo"
          data-testid="fiscal-setup-banner-close"
          (click)="modalOpen.set(true)"
        >
          <app-icon name="close" [size]="14" />
        </button>
      </div>
    }
    <app-banner-dismiss-modal
      [isOpen]="modalOpen()"
      (isOpenChange)="modalOpen.set($event)"
      [bannerTitle]="text()"
      (choose)="apply($event)"
    />
  `,
})
export class FiscalSetupBannerComponent implements OnInit {
  private readonly authFacade = inject(AuthFacade);
  private readonly operations = inject(FiscalOperationsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly dismissals = inject(BannerDismissService);
  private readonly document = inject(DOCUMENT);

  readonly bannerId = FISCAL_SETUP_BANNER_ID;
  readonly modalOpen = signal(false);

  readonly route = FISCAL_SETUP_BANNER_ROUTE;
  /**
   * Fixed px (not rem): stays inside 30-40 px even with a large browser font.
   * The row avoids the `flex gap-2 items-center` trio on purpose: a global
   * stylesheet (organization orders list) forces wrap/fit-content on it.
   */
  readonly heightPx = FISCAL_SETUP_BANNER_HEIGHT_PX;
  readonly checklist = signal<FiscalConfigChecklist | null>(null);

  /** Store that owns its fiscal scope + owner or fiscal dashboard reader. */
  readonly canSee = computed(
    () =>
      this.authFacade.fiscalScope() === 'STORE' &&
      (this.authFacade.isOwner() ||
        this.authFacade.hasPermission(FISCAL_SETUP_BANNER_PERMISSION)),
  );

  readonly missing = computed(
    () => this.checklist()?.items.filter((item) => !item.complete).length ?? 0,
  );

  /** Fiscal identity loaded + at least one area configured (QUI-1286). */
  readonly wizardStarted = computed(() => {
    const identity = this.checklist()?.items.find((item) => item.key === 'fiscal_identity');
    return (
      identity?.complete === true &&
      hasStartedFiscalAreas(this.authFacade.fiscalStatus() as FiscalStatusBlock | null)
    );
  });

  readonly dismissed = computed(() => this.dismissals.isDismissed(this.bannerId));

  readonly visible = computed(
    () => this.canSee() && this.wizardStarted() && this.missing() > 0 && !this.dismissed(),
  );

  readonly text = computed(() =>
    this.missing() === 1
      ? 'Falta 1 configuración fiscal'
      : `Faltan ${this.missing()} configuraciones fiscales`,
  );

  apply(choice: BannerDismissChoice): void {
    this.modalOpen.set(false);
    if (choice.kind === 'forever') this.dismissals.dismissForever(this.bannerId);
    else this.dismissals.snooze(this.bannerId, '', choice.ms);
    // The X is gone: keyboard and screen-reader users continue from <main>.
    setTimeout(() => {
      const active = this.document.activeElement;
      if (active && active !== this.document.body) return;
      const main = this.document.querySelector<HTMLElement>('main');
      if (!main) return;
      if (!main.hasAttribute('tabindex')) {
        main.setAttribute('tabindex', '-1');
        main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true });
      }
      main.focus({ preventScroll: true });
    }, 0);
  }

  ngOnInit(): void {
    if (!this.canSee()) return;
    this.operations
      .getConfigChecklist('store')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.checklist.set(response?.data ?? null),
        // Informational: a load error keeps the banner hidden.
        error: () => this.checklist.set(null),
      });
  }
}
