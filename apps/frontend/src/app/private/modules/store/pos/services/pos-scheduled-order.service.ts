import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { selectStoreSettings } from '../../../../../core/store/auth/auth.selectors';
import { registerStoreSwitchReset } from '../../../../../core/utils/store-scoped-cache';

export type SlotBlockedReason =
  | 'lead_time'
  | 'too_far'
  | 'slot_full'
  | 'day_full'
  | null;

export interface FulfillmentSlot {
  start: string;
  end: string;
  local_start: string;
  local_end: string;
  capacity: number;
  taken: number;
  available: boolean;
  blocked_reason: SlotBlockedReason;
}

export interface FulfillmentDay {
  date: string;
  day_of_week: number;
  blocked_reason: 'day_blocked' | null;
  exception_reason?: string | null;
  day_capacity?: number | null;
  day_taken?: number;
  slots: FulfillmentSlot[];
}

/** Minimal local view of `store_settings.scheduled_orders` (model owned elsewhere). */
interface ScheduledOrdersSettingsView {
  enabled?: boolean;
  max_days_ahead?: number;
}

interface StoreSettingsView {
  scheduled_orders?: ScheduledOrdersSettingsView;
  product_options?: { enabled?: boolean };
}

/**
 * Payload block sent to `POST /store/payments/pos`. El tipo de entrega del
 * agendamiento lo deriva el backend del método de envío elegido en el cobro.
 */
export interface PosSchedulePayload {
  start: string;
  end: string;
}

const MAX_RANGE_DAYS = 62;

/** YYYY-MM-DD en hora local (sin pasar por UTC). */
function toLocalDateString(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/**
 * Holds the scheduled-order choice made in the POS checkout (one per sale) and
 * reads availability. The checkout splits the picker across steps (toggle in
 * Pedido, day/slot in Cliente, summary in Envío, where the store's shipping
 * methods are chosen), so the picker state lives here and every section reads
 * the same signals. The state survives closing the checkout modal: it is only
 * dropped by `reset()` (toggle off, charge completed, cart emptied or store
 * switch). With the setting off (default) `enabled()` is false, the UI never
 * renders and the sale payload never carries `schedule` (see
 * `PosPaymentService.withSchedule`).
 */
@Injectable({ providedIn: 'root' })
export class PosScheduledOrderService {
  private readonly http = inject(HttpClient);
  private readonly store = inject(Store);
  private readonly apiUrl = `${environment.apiUrl}/store/scheduled-orders`;

  private readonly settings = signal<ScheduledOrdersSettingsView | null>(null);

  readonly enabled = computed(() => this.settings()?.enabled === true);
  readonly maxDaysAhead = computed(() => this.settings()?.max_days_ahead ?? 14);

  /** Current choice; null when the sale is not scheduled. */
  readonly schedule = signal<PosSchedulePayload | null>(null);

  // ── Picker state shared by the checkout steps ──────────────────────────
  readonly active = signal(false);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly days = signal<FulfillmentDay[]>([]);
  readonly selectedDate = signal<string | null>(null);
  readonly selectedStart = signal<string | null>(null);
  /**
   * Delivery lane ('mesa' | 'llevar' | 'enviar') the cashier had before the
   * scheduled order forced the delivery lane; kept so "Quitar" can give it back.
   */
  readonly previousDelivery = signal<string | null>(null);
  /**
   * Set by `reset({ revertDelivery: true })`: the lane the checkout must restore.
   * The checkout consumes it (and clears it) because it owns the lane.
   */
  readonly revertDelivery = signal<string | null>(null);
  /** Set by the checkout when it refuses to advance; shows the missing field. */
  readonly showValidation = signal(false);
  readonly selectedDay = computed(
    () => this.days().find((d) => d.date === this.selectedDate()) ?? null,
  );
  readonly hasSlot = computed(
    () => !!this.selectedDay()?.slots.some((s) => s.start === this.selectedStart()),
  );

  constructor() {
    this.store.select(selectStoreSettings).pipe(takeUntilDestroyed()).subscribe((s) => {
      this.settings.set((s as StoreSettingsView | null)?.scheduled_orders ?? null);
    });
    // The choice belongs to the store where it was made: switching store
    // (in-page, no reload) drops it so it never travels with another store's sale.
    const unregister = registerStoreSwitchReset(() => this.reset());
    inject(DestroyRef).onDestroy(unregister);
  }

  getAvailability(from: string, to: string): Observable<FulfillmentDay[]> {
    const params = new HttpParams().set('from', from).set('to', to);
    return this.http
      .get<{ data?: FulfillmentDay[] } | FulfillmentDay[]>(
        `${this.apiUrl}/availability`,
        { params },
      )
      .pipe(map((r) => (Array.isArray(r) ? r : (r?.data ?? []))));
  }

  setSchedule(value: PosSchedulePayload | null): void {
    this.schedule.set(value);
  }

  clear(): void {
    this.schedule.set(null);
  }

  activate(): void {
    this.active.set(true);
    this.showValidation.set(false);
    this.loadAvailability();
  }

  /**
   * Drops the whole choice. Only for an explicit end of the scheduled order:
   * toggle off ("Quitar programación"), charge completed or cart emptied.
   * Closing the checkout modal must NOT call it.
   */
  reset(opts: { revertDelivery?: boolean } = {}): void {
    this.revertDelivery.set(opts.revertDelivery ? this.previousDelivery() : null);
    this.previousDelivery.set(null);
    this.active.set(false);
    this.days.set([]);
    this.selectedDate.set(null);
    this.selectedStart.set(null);
    this.loadError.set(null);
    this.showValidation.set(false);
    this.clear();
  }

  /** Remembers the lane that scheduling is about to override (only the first time per schedule). */
  rememberDelivery(choice: string): void {
    if (this.previousDelivery() === null) this.previousDelivery.set(choice);
  }

  selectDay(date: string): void {
    if (this.days().find((d) => d.date === date)?.blocked_reason) return;
    if (this.selectedDate() === date) return;
    this.selectedDate.set(date);
    this.selectedStart.set(null);
    this.clear();
  }

  selectSlot(s: FulfillmentSlot): void {
    if (!s.available || s.blocked_reason) return;
    this.selectedStart.set(s.start);
    this.syncSchedule();
  }

  private syncSchedule(): void {
    const slot = this.selectedDay()?.slots.find((s) => s.start === this.selectedStart());
    if (!slot) {
      this.clear();
      return;
    }
    this.setSchedule({ start: slot.start, end: slot.end });
  }

  private loadAvailability(): void {
    const ahead = Math.min(this.maxDaysAhead(), MAX_RANGE_DAYS - 1);
    const from = new Date();
    const to = new Date();
    to.setDate(to.getDate() + ahead);
    this.loading.set(true);
    this.loadError.set(null);
    this.getAvailability(toLocalDateString(from), toLocalDateString(to)).subscribe({
      next: (days) => {
        this.days.set(days);
        this.loading.set(false);
      },
      error: () => {
        this.loading.set(false);
        this.loadError.set('No se pudo cargar la disponibilidad. Intenta de nuevo.');
      },
    });
  }
}
