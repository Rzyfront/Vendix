import {
  Component,
  ChangeDetectionStrategy,
  inject,
  computed,
  effect,
  output,
  untracked,
} from '@angular/core';

import { DismissibleBannerComponent } from '../../../../../../shared/components/dismissible-banner/dismissible-banner.component';
import {
  BannerDismissService,
  BannerDismissType,
} from '../../../../../../shared/components/dismissible-banner/banner-dismiss.service';
import { WeeklyReportService } from '../../services/weekly-report.service';
import { WeeklyReportSnapshot, WeeklyTier } from '../../interfaces/weekly-report.interface';

const TIER_BANNER: Record<WeeklyTier, { icon: string; label: string }> = {
  ZERO: { icon: 'sparkles', label: 'Tu semana te espera' },
  BELOW: { icon: 'chart-line', label: 'Resumen semanal' },
  ABOVE: { icon: 'flame', label: '¡Buena semana!' },
  STELLAR: { icon: 'trophy', label: '¡Semana increíble!' },
};

/** Storage id used by `BannerDismissService` (per user and store). */
export const WEEKLY_REPORT_BANNER_ID = 'weekly-report';

/**
 * Pre-shared-banner key (`<prefix>:<storeId>:<weekStartDate>` = '1', no user
 * id). Read once to carry this week's "don't show again" over, then removed.
 */
export const LEGACY_WEEKLY_DISMISS_PREFIX = 'vendix:weekly-report:dismissed:';

/**
 * "Tu semana en Vendix" notice, built on the shared `app-dismissible-banner`
 * (same 60px resting layout on phones, X and "No volver a mostrar").
 *
 * - Tapping the title area emits `openTakeover` (the layout opens the modal);
 *   the expanded state also offers a "Ver resumen" button.
 * - X opens the shared close modal (QUI-1286): remind later, or
 *   "No volver a mostrar" to hide this week's report for good. The dismissal
 *   version is `week_start_date`, so next week's report is new content and
 *   shows again (same rule as the fiscal and subscription notices).
 * - Persistence lives in `BannerDismissService`: per user AND per store.
 *
 * Shown only when there is a report the user has not opened yet.
 */
@Component({
  selector: 'app-weekly-report-banner',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [DismissibleBannerComponent],
  template: `
    @if (showBanner()) {
      <app-dismissible-banner
        class="wr-banner"
        [bannerId]="bannerId"
        [version]="version()"
        title="Tu semana en Vendix"
        [detail]="bannerCopy().label"
        [icon]="bannerCopy().icon"
        tone="primary"
        closeLabel="Cerrar resumen semanal"
        [actionLabel]="'Abrir resumen semanal: ' + bannerCopy().label"
        (activate)="onOpen()"
        (dismissedBy)="dismissed.emit($event)"
      >
        <button type="button" class="wr-banner__cta" (click)="onOpen()">
          Ver resumen
        </button>
      </app-dismissible-banner>
    }
  `,
  styles: [
    `
      :host {
        display: block;
      }

      .wr-banner__cta {
        display: inline-flex;
        align-items: center;
        min-height: 40px;
        padding: 0 4px;
        border: 0;
        background: transparent;
        color: var(--vx-primary-text, var(--color-primary));
        font: inherit;
        font-size: 0.85rem;
        font-weight: 600;
        white-space: nowrap;
        cursor: pointer;
      }

      .wr-banner__cta:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }
    `,
  ],
})
export class WeeklyReportBannerComponent {
  private readonly service = inject(WeeklyReportService);
  private readonly dismissals = inject(BannerDismissService);

  readonly bannerId = WEEKLY_REPORT_BANNER_ID;

  // Outputs
  readonly openTakeover = output<WeeklyReportSnapshot>();
  readonly dismissed = output<BannerDismissType>();

  // Exposed state
  readonly report = this.service.latestReport;
  readonly loading = this.service.loading;
  readonly hasUnviewed = this.service.hasUnviewedReport;
  readonly hasReport = this.service.hasReport;

  /** Dismissal version: a new closed week is new content. */
  readonly version = computed(() => this.report()?.week_start_date ?? '');

  /**
   * Only with a loaded report the user has not opened yet (`viewed_at`
   * null). Snooze/forever is handled by the shared banner.
   */
  readonly showBanner = computed<boolean>(
    () => this.hasReport() && this.hasUnviewed() && this.report() !== null,
  );

  readonly bannerCopy = computed(() => {
    const tier: WeeklyTier = this.report()?.tier ?? 'BELOW';
    return TIER_BANNER[tier];
  });

  constructor() {
    // Legacy "No ver más esta semana": when this week's report is known,
    // migrate its old key to a `forever` dismissal of the shared banner and
    // delete every old key (they are no longer read anywhere).
    let migrated = false;
    effect(() => {
      const r = this.report();
      if (migrated || !r) return;
      migrated = true;
      untracked(() => this.migrateLegacyDismissal(r));
    });
  }

  private migrateLegacyDismissal(r: WeeklyReportSnapshot): void {
    let storage: Storage | null = null;
    try {
      storage = globalThis.localStorage ?? null;
    } catch {
      return;
    }
    if (!storage) return;
    try {
      const current = `${LEGACY_WEEKLY_DISMISS_PREFIX}${r.store_id}:${r.week_start_date}`;
      if (storage.getItem(current) === '1') {
        this.dismissals.dismissForever(this.bannerId, r.week_start_date);
      }
      const legacy: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key?.startsWith(LEGACY_WEEKLY_DISMISS_PREFIX)) legacy.push(key);
      }
      legacy.forEach((key) => storage!.removeItem(key));
    } catch {
      // Storage unavailable: the banner simply shows.
    }
  }

  onOpen(): void {
    const r = this.report();
    if (r) {
      this.openTakeover.emit(r);
    }
  }
}
