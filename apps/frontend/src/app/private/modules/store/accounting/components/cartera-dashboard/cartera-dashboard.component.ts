import {Component, inject, signal, computed,
  DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DatePipe } from '@angular/common';


import { CarteraService } from '../../services/cartera.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  CarteraDashboard,
  AgingReport,
  AgingBucket,
  AccountReceivable,
  UpcomingPayable} from '../../interfaces/cartera.interface';
import {
  CardComponent,
  IconComponent,
  StatsComponent,
  AlertBannerComponent,
  ButtonComponent} from '../../../../../../shared/components/index';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';

@Component({
  selector: 'vendix-cartera-dashboard',
  standalone: true,
  imports: [
    DatePipe,
    CardComponent,
    IconComponent,
    StatsComponent,
    AlertBannerComponent,
    ButtonComponent,
  ],
  templateUrl: './cartera-dashboard.component.html'})
export class CarteraDashboardComponent {
  private destroyRef = inject(DestroyRef);
private carteraService = inject(CarteraService);
  private currencyService = inject(CurrencyFormatService);

  // Data
  readonly ar_dashboard = signal<CarteraDashboard | null>(null);
  readonly ap_dashboard = signal<CarteraDashboard | null>(null);
  readonly ar_aging = signal<AgingReport | null>(null);
  readonly ap_aging = signal<AgingReport | null>(null);
  readonly ar_upcoming = signal<AccountReceivable[]>([]);
  readonly ap_upcoming = signal<UpcomingPayable[]>([]);
  readonly is_loading = signal(true);
  readonly error = signal<string | null>(null);

  constructor() {
    this.loadAll();
  }
  loadAll(): void {
    this.is_loading.set(true);
    this.error.set(null);
    let pending = 6;
    const done = () => {
      pending--;
      if (pending === 0) this.is_loading.set(false);
    };
    const fail = (err: unknown) => {
      this.error.set(parseApiError(err).userMessage);
      done();
    };

    this.carteraService
      .getArDashboard()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (r) => { this.ar_dashboard.set(r.data); done(); }, error: fail });

    this.carteraService
      .getApDashboard()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (r) => { this.ap_dashboard.set(r.data); done(); }, error: fail });

    this.carteraService
      .getArAging()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (r) => { this.ar_aging.set(r.data); done(); }, error: fail });

    this.carteraService
      .getApAging()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (r) => { this.ap_aging.set(r.data); done(); }, error: fail });

    this.carteraService
      .getArUpcoming(7)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (r) => { this.ar_upcoming.set(r.data); done(); }, error: fail });

    this.carteraService
      .getApUpcoming(7)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (r) => { this.ap_upcoming.set(r.data); done(); }, error: fail });
  }

  // ── Format helpers ──────────────────────────────────

  format(value: number): string {
    return this.currencyService.format(value || 0);
  }

  readonly ar_total_pending = computed(() => this.format(this.ar_dashboard()?.total_pending || 0));
  readonly ar_total_overdue = computed(() => this.format(this.ar_dashboard()?.total_overdue || 0));
  readonly ar_due_soon = computed(() => this.format(this.ar_dashboard()?.due_soon || 0));
  readonly ar_collected_month = computed(() => this.format(this.ar_dashboard()?.collected_this_month || 0));
  readonly ap_total_pending = computed(() => this.format(this.ap_dashboard()?.total_pending || 0));
  readonly ap_total_overdue = computed(() => this.format(this.ap_dashboard()?.total_overdue || 0));
  readonly ap_due_soon = computed(() => this.format(this.ap_dashboard()?.due_soon || 0));
  readonly ap_paid_month = computed(() => this.format(this.ap_dashboard()?.paid_this_month || 0));

  // ── Aging helpers ───────────────────────────────────

  getAgingBarWidth(bucket: AgingBucket, report: AgingReport): string {
    if (!report || report.totals.grand_total === 0) return '0%';
    const pct = (bucket.total / report.totals.grand_total) * 100;
    return `${Math.max(pct, 2)}%`;
  }

  getAgingBarColor(index: number): string {
    const colors = [
      'bg-success',
      'bg-[var(--color-info)]',
      'bg-warning',
      'bg-[color-mix(in_srgb,var(--color-warning),var(--color-error))]',
      'bg-error',
      'bg-[color-mix(in_srgb,var(--color-error),var(--color-text-primary)_35%)]',
    ];
    return colors[index] || 'bg-[var(--color-text-secondary)]';
  }
}
