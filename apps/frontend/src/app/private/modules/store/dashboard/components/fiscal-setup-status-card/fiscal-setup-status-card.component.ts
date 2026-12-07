import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  ButtonComponent,
  CardComponent,
  IconComponent,
} from '../../../../../../shared/components/index';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import {
  FiscalConfigChecklist,
  FiscalConfigChecklistItem,
} from '../../../../fiscal-operations/interfaces/fiscal-operations.interface';
import { fiscalChecklistRoute } from '../../../../fiscal-operations/utils/fiscal-checklist-route.util';

/** Same permission as `GET /store/fiscal/config-checklist`. */
export const FISCAL_SETUP_STATUS_PERMISSION = 'store:fiscal:dashboard:read';
/** Pending items listed on the card; the rest live in Operación fiscal. */
export const FISCAL_SETUP_STATUS_MAX_ITEMS = 3;
export const FISCAL_SETUP_STATUS_ROUTE = '/admin/fiscal';

/**
 * QUI-1084 — "Estado de tu configuración fiscal" on the store home summary.
 * Reads the same `config-checklist` the super admin and Operación fiscal use
 * (backend `FiscalConfigChecklistService`), so the % and the pending pieces
 * match everywhere. Shown only while the setup is incomplete, to whoever can
 * read the fiscal dashboard of a store that owns its fiscal scope; it never
 * blocks anything and a load error just hides it.
 */
@Component({
  selector: 'app-fiscal-setup-status-card',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, CardComponent, IconComponent],
  template: `
    @if (visible(); as cl) {
      <app-card [responsive]="true" data-testid="fiscal-setup-status-card">
        <div class="flex items-center gap-2">
          <app-icon name="clipboard-list" [size]="18" class="text-text-secondary" />
          <h3 class="text-sm font-semibold text-text-primary">
            Estado de tu configuración fiscal
          </h3>
          <span
            class="ml-auto text-sm font-semibold"
            [class]="pctTextClass()"
            data-testid="fiscal-setup-status-pct"
          >
            {{ cl.completion_pct }}% completo
          </span>
        </div>

        <div
          class="mt-3 h-2 w-full overflow-hidden rounded-full bg-[var(--color-surface-secondary)]"
        >
          <div
            class="h-full rounded-full bg-success transition-all"
            [style.width.%]="cl.completion_pct"
          ></div>
        </div>

        <p class="mt-3 text-xs text-text-secondary" data-testid="fiscal-setup-status-summary">
          {{ summaryText() }}
        </p>

        <ul class="mt-3 flex flex-col gap-2">
          @for (item of shownPending(); track item.key) {
            <li>
              <button
                type="button"
                [class]="itemClass(item)"
                [attr.aria-label]="item.label + ': pendiente'"
                [disabled]="!routeFor(item)"
                (click)="goTo(item)"
              >
                <app-icon name="alert-circle" [size]="18" class="text-warning" />
                <span class="min-w-0 flex-1">
                  <span class="block text-xs font-semibold text-text-primary">
                    {{ item.label }}
                  </span>
                  <span class="mt-0.5 block truncate text-[11px] text-text-secondary">
                    {{ item.detail }}
                  </span>
                </span>
                @if (routeFor(item)) {
                  <app-icon name="chevron-right" [size]="14" class="text-text-secondary" />
                }
              </button>
            </li>
          }
        </ul>

        <div class="mt-3 flex justify-end">
          <app-button variant="outline" size="sm" (clicked)="openFiscalOperations()">
            Ver configuración fiscal
          </app-button>
        </div>
      </app-card>
    }
  `,
})
export class FiscalSetupStatusCardComponent implements OnInit {
  private readonly authFacade = inject(AuthFacade);
  private readonly operations = inject(FiscalOperationsService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly checklist = signal<FiscalConfigChecklist | null>(null);

  /** Store that owns its fiscal scope + owner or fiscal dashboard reader. */
  readonly canSee = computed(
    () =>
      this.authFacade.fiscalScope() === 'STORE' &&
      (this.authFacade.isOwner() ||
        this.authFacade.hasPermission(FISCAL_SETUP_STATUS_PERMISSION)),
  );

  readonly pending = computed<FiscalConfigChecklistItem[]>(
    () => this.checklist()?.items.filter((item) => !item.complete) ?? [],
  );

  /** The checklist while something is missing; null hides the card. */
  readonly visible = computed<FiscalConfigChecklist | null>(() => {
    const cl = this.checklist();
    if (!cl || !this.canSee()) return null;
    return this.pending().length > 0 ? cl : null;
  });

  readonly shownPending = computed(() =>
    this.pending().slice(0, FISCAL_SETUP_STATUS_MAX_ITEMS),
  );

  readonly summaryText = computed(() => {
    const total = this.checklist()?.items.length ?? 0;
    const missing = this.pending().length;
    const ready = total - missing;
    const extra = missing - this.shownPending().length;
    const base = `${ready} de ${total} piezas listas.`;
    return extra > 0
      ? `${base} Te faltan ${missing}; abajo las primeras ${this.shownPending().length}.`
      : `${base} Te ${missing === 1 ? 'falta 1' : `faltan ${missing}`}.`;
  });

  ngOnInit(): void {
    if (!this.canSee()) return;
    this.operations
      .getConfigChecklist('store')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.checklist.set(response?.data ?? null),
        // Informational card: a load error just keeps it hidden.
        error: () => this.checklist.set(null),
      });
  }

  pctTextClass(): string {
    const pct = this.checklist()?.completion_pct ?? 0;
    if (pct >= 100) return 'text-success';
    if (pct >= 60) return 'text-warning';
    return 'text-error';
  }

  itemClass(item: FiscalConfigChecklistItem): string {
    const base =
      'flex w-full items-center gap-2.5 rounded-lg border border-warning bg-warning-light p-3 text-left transition-colors';
    return this.routeFor(item) ? `${base} cursor-pointer hover:border-primary` : base;
  }

  routeFor(item: FiscalConfigChecklistItem): string | null {
    return fiscalChecklistRoute(item.link_hint, { scope: 'store' });
  }

  goTo(item: FiscalConfigChecklistItem): void {
    const route = this.routeFor(item);
    if (route) void this.router.navigateByUrl(route);
  }

  openFiscalOperations(): void {
    void this.router.navigateByUrl(FISCAL_SETUP_STATUS_ROUTE);
  }
}
