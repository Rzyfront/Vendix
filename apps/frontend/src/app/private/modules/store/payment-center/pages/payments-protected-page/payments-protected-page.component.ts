import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { Subscription } from 'rxjs';
import {
  ButtonComponent,
  EmptyStateComponent,
  IconComponent,
  ModalComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../shared/components';
import { DateRangeFilterComponent } from '../../../../../../shared/components/date-range-filter/date-range-filter.component';
import type { DateRangeFilter } from '../../../../../../shared/interfaces/date-range-filter.interface';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { storeToday } from '../../../../../../shared/utils/date.util';
import { resolvePresetRange } from '../../../../../../shared/utils/date-range-presets.util';
import { downloadBlob } from '../../../../../../shared/utils/download-blob.util';
import {
  InsightItem,
  InsightItemsFilters,
  InsightsFilters,
  PaymentInsights,
  REASON_LABELS,
} from '../../interfaces/payment-insights.interface';
import { PaymentInsightsService } from '../../services/payment-insights.service';
import {
  countLabel,
  durationLabel,
  growthLabel,
  hourLabel,
  placeLabel,
  reasonPill,
  whenLabel,
} from '../../utils/payment-insights-view.util';

const ALL_STORES = 'all';
const PAGE_SIZE = 20;
const TOP_CASHIERS = 6;

type Slice = Omit<InsightItemsFilters, keyof InsightsFilters | 'page' | 'limit'> & { store_id?: number };

/**
 * Pestaña «Plata protegida» (QUI-1463): lo confirmado por transferencia, lo que
 * se frenó y por qué. Cada número abre sus pagos.
 */
@Component({
  selector: 'app-payments-protected-page',
  standalone: true,
  imports: [
    ButtonComponent,
    DateRangeFilterComponent,
    EmptyStateComponent,
    IconComponent,
    ModalComponent,
    SelectorComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payments-protected-page.component.html',
})
export class PaymentsProtectedPageComponent implements OnInit {
  private readonly api = inject(PaymentInsightsService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly currency = inject(CurrencyFormatService);
  private readonly timezone = inject(StoreSettingsFacade).timezone;
  private loadSub?: Subscription;
  private itemsSub?: Subscription;

  readonly range = signal<DateRangeFilter>(
    resolvePresetRange('thisMonth', storeToday(this.timezone())) ?? { start_date: '', end_date: '' },
  );
  readonly store = signal<string | number>(ALL_STORES);
  readonly data = signal<PaymentInsights | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly exporting = signal(false);

  readonly storeOptions = computed(() => [
    { value: ALL_STORES, label: 'Todas las sedes' },
    ...(this.data()?.stores ?? []).map((store) => ({ value: store.id, label: store.name })),
  ]);
  readonly growth = computed(() => {
    const confirmed = this.data()?.confirmed;
    return confirmed ? growthLabel(confirmed) : '';
  });
  readonly average = computed(() => {
    const seconds = this.data()?.confirm_time.average_seconds;
    return seconds == null ? '—' : durationLabel(seconds);
  });
  readonly oldest = computed(() => {
    const at = this.data()?.pending.oldest_at;
    return at ? `el más viejo, hace ${durationLabel(Math.max(0, (Date.now() - Date.parse(at)) / 1000))}` : '';
  });
  readonly reasons = computed(() => withWidth(this.data()?.reasons ?? []));
  readonly banks = computed(() => withWidth(this.data()?.banks ?? []));
  readonly stores = computed(() => this.data()?.by_store ?? []);
  readonly allCashiers = signal(false);
  readonly cashiers = computed(() => {
    const all = this.data()?.cashiers ?? [];
    return this.allCashiers() ? all : all.slice(0, TOP_CASHIERS);
  });
  readonly hiddenCashiers = computed(() => (this.data()?.cashiers.length ?? 0) - this.cashiers().length);
  /** Un comprobante con dos motivos sale en los dos: las filas suman más que el total. */
  readonly reasonsOverlap = computed(() => {
    const panel = this.data();
    return !!panel && panel.reasons.reduce((sum, row) => sum + row.count, 0) > panel.blocked.count;
  });
  readonly hours = computed(() => {
    const hours = this.data()?.hours ?? [];
    const max = Math.max(1, ...hours.map((hour) => hour.count));
    return hours.map((hour) => ({
      ...hour,
      height: Math.max(8, Math.round((hour.count / max) * 100)),
      // Las horas que más se repiten; con una sola altura no hay pico.
      peak: hours.length > 1 && hour.count >= max * 0.8 && hours.some((other) => other.count < max * 0.8),
    }));
  });

  readonly listOpen = signal(false);
  readonly listTitle = signal('');
  readonly items = signal<InsightItem[]>([]);
  readonly itemsTotal = signal(0);
  readonly itemsLoading = signal(false);
  readonly itemsError = signal<string | null>(null);
  private slice: Slice = { kind: 'confirmed' };
  private page = 1;

  readonly REASON_LABELS = REASON_LABELS;
  readonly hourLabel = hourLabel;
  readonly place = placeLabel;
  readonly count = countLabel;
  readonly money = (value: number): string => this.currency.format(value);
  readonly when = (iso: string): string => whenLabel(iso, this.timezone());
  readonly alsoLabel = (item: InsightItem): string => (item.also ?? []).map((reason) => REASON_LABELS[reason]).join(' · ');
  readonly pill = (item: InsightItem) => reasonPill(item, this.money);

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loadSub?.unsubscribe();
    this.loading.set(true);
    this.loadError.set(null);
    this.loadSub = this.api
      .overview(this.filters())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => {
          this.data.set(data);
          this.loading.set(false);
        },
        error: (error) => {
          this.loadError.set(extractApiErrorMessage(error));
          this.loading.set(false);
        },
      });
  }

  onRange(range: DateRangeFilter): void {
    if (!range.start_date || !range.end_date) return;
    this.range.set(range);
    this.load();
  }

  onStore(value: string | number | null): void {
    this.store.set(value ?? ALL_STORES);
    this.load();
  }

  export(): void {
    if (this.exporting()) return;
    this.exporting.set(true);
    const { start_date, end_date } = this.range();
    this.api
      .export(this.filters())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          downloadBlob(blob, `plata_protegida_${start_date.slice(0, 10)}_${end_date.slice(0, 10)}.xlsx`);
          this.exporting.set(false);
        },
        error: () => {
          this.toast.error('No pudimos preparar el archivo. Inténtalo de nuevo.');
          this.exporting.set(false);
        },
      });
  }

  openList(title: string, slice: Slice): void {
    this.slice = slice;
    this.page = 1;
    this.listTitle.set(title);
    this.items.set([]);
    this.itemsTotal.set(0);
    this.listOpen.set(true);
    this.loadItems();
  }

  /** Un intento de la lista reciente ya viene completo: se abre solo ese. */
  openAttempt(item: InsightItem): void {
    this.itemsSub?.unsubscribe();
    this.listTitle.set('Intento frenado');
    this.items.set([item]);
    this.itemsTotal.set(1);
    this.itemsLoading.set(false);
    this.itemsError.set(null);
    this.listOpen.set(true);
  }

  loadMore(): void {
    this.page += 1;
    this.loadItems();
  }

  loadItems(): void {
    this.itemsSub?.unsubscribe();
    this.itemsLoading.set(true);
    this.itemsError.set(null);
    const { store_id, ...slice } = this.slice;
    const page = this.page;
    this.itemsSub = this.api
      .items({
        ...this.filters(),
        ...(store_id ? { store_ids: [store_id] } : {}),
        ...slice,
        page,
        limit: PAGE_SIZE,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data, total }) => {
          this.items.update((items) => (page === 1 ? data : [...items, ...data]));
          this.itemsTotal.set(total);
          this.itemsLoading.set(false);
        },
        error: (error) => {
          this.itemsError.set(extractApiErrorMessage(error));
          this.itemsLoading.set(false);
        },
      });
  }

  /** El detalle solo abre pagos de la tienda en la que se está trabajando. */
  openPayment(ref: string): void {
    this.listOpen.set(false);
    void this.router.navigate(['/admin/payments/detail', ref], { state: { from: '/admin/payments/protected' } });
  }

  private filters(): InsightsFilters {
    const { start_date, end_date } = this.range();
    const store = this.store();
    return {
      date_from: start_date.slice(0, 10),
      date_to: end_date.slice(0, 10),
      ...(store === ALL_STORES ? {} : { store_ids: [Number(store)] }),
    };
  }
}

/** Ancho de cada barra frente a la mayor. */
function withWidth<T extends { amount: number; count: number }>(rows: T[]): (T & { width: number })[] {
  const max = Math.max(1, ...rows.map((row) => row.amount));
  return rows.map((row) => ({ ...row, width: row.count ? Math.max(3, Math.round((row.amount / max) * 100)) : 0 }));
}
