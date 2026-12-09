import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { IconComponent } from '../../../../../../shared/components/index';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import { FiscalConfigChecklist } from '../../../../fiscal-operations/interfaces/fiscal-operations.interface';

/** Same permission as `GET /store/fiscal/config-checklist`. */
export const FISCAL_SETUP_BANNER_PERMISSION = 'store:fiscal:dashboard:read';
/** Operación fiscal dashboard: where every missing piece is detailed. */
export const FISCAL_SETUP_BANNER_ROUTE = '/admin/fiscal/dashboard';
/** Main-dashboard rule: one line, 30-40 px. */
export const FISCAL_SETUP_BANNER_HEIGHT_PX = 36;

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
 */
@Component({
  selector: 'app-fiscal-setup-banner',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, RouterLink],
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
      </div>
    }
  `,
})
export class FiscalSetupBannerComponent implements OnInit {
  private readonly authFacade = inject(AuthFacade);
  private readonly operations = inject(FiscalOperationsService);
  private readonly destroyRef = inject(DestroyRef);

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

  readonly visible = computed(() => this.canSee() && this.missing() > 0);

  readonly text = computed(() =>
    this.missing() === 1
      ? 'Falta 1 configuración fiscal'
      : `Faltan ${this.missing()} configuraciones fiscales`,
  );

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
