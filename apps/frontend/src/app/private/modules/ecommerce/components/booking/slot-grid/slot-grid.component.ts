import {
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpClient, HttpParams } from '@angular/common/http';
import { map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { SpinnerComponent } from '../../../../../../shared/components/spinner/spinner.component';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import { bookingEndDateFor, endsOnLaterDayLabel } from '../../../../../../shared/utils/schedule-window.util';

export interface BookingSlot {
  date: string;
  start_time: string;
  end_time: string;
  /** Day the slot ends when it is not its start day (a service that crosses midnight). */
  end_date?: string;
  available_providers: Array<{ id: number; display_name: string; avatar_url?: string | null }>;
  total_available: number;
  total_capacity?: number;
  booked_count?: number;
  station_id?: number;
  station_name?: string;
  /** The station requires a deposit or a payment to book: hold + payment page, never the cart. */
  charges_online?: boolean;
  /** QUI-1413: nothing is asked to book it: booked right away, paid at the store. */
  pays_at_store?: boolean;
}

/**
 * SlotGridComponent
 *
 * Picker de slots para el Step 2 ecommerce. Cada slot se pinta con color
 * + ícono según skill `vendix-ui-ux` §6 (verde+check / rojo+X), ayudando al
 * cliente a distinguir slots disponibles de reservados sin ambigüedad.
 *
 * Mobile-first: grid 2 cols en <480px, 3 cols en <768px, 4 cols en ≥768px.
 */
@Component({
  selector: 'app-slot-grid',
  standalone: true,
  imports: [CommonModule, IconComponent, SpinnerComponent],
  templateUrl: './slot-grid.component.html',
  styleUrls: ['./slot-grid.component.scss'],
})
export class SlotGridComponent {
  private readonly http = inject(HttpClient);

  readonly productId = input.required<number>();
  readonly providerId = input<number | null>(null);
  /** QUI-1155 pulido: the chosen variant, so its own duration rules the slots (as the POS). */
  readonly productVariantId = input<number | null>(null);
  readonly date = input.required<string>();   // YYYY-MM-DD
  /** Free booking (QUI-1090 C): no seat counts are shown, only whether the slot can be taken. */
  readonly freeBooking = input(false);

  readonly slotSelected = output<BookingSlot>();

  readonly loading = signal(true);
  readonly slots = signal<BookingSlot[]>([]);
  readonly selectedKey = signal<string | null>(null);

  /** Group slots by morning/afternoon/evening for the section headers. */
  readonly groupedSlots = computed(() => {
    const buckets = { MANANA: [] as BookingSlot[], TARDE: [] as BookingSlot[], NOCHE: [] as BookingSlot[] };
    for (const s of this.slots()) {
      const hour = parseInt(s.start_time.split(':')[0], 10);
      if (hour < 12) buckets.MANANA.push(s);
      else if (hour < 19) buckets.TARDE.push(s);
      else buckets.NOCHE.push(s);
    }
    return buckets;
  });

  /**
   * Same grouping as `groupedSlots`, but with past start times hidden
   * when the date is today. The backend hands us the full day's
   * availability regardless of the clock — without this filter the
   * customer could try to book a 10:00 AM slot that's already in the
   * past. We normalize `date()` because the parent may forward the
   * value as either `"2026-07-25"` (date-only) or
   * `"2026-07-25T00:00:00.000Z"` (Prisma Date serialized to ISO).
   */
  readonly visibleGroupedSlots = computed(() => {
    const buckets = { MANANA: [] as BookingSlot[], TARDE: [] as BookingSlot[], NOCHE: [] as BookingSlot[] };
    const rawDate = this.date();
    const date = rawDate ? rawDate.split('T')[0] : '';
    const today = toLocalDateString(new Date());
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const isToday = date === today;
    for (const s of this.slots()) {
      if (isToday) {
        const [h, m] = s.start_time.split(':').map(Number);
        if (h * 60 + m <= nowMinutes) continue;
      }
      const hour = parseInt(s.start_time.split(':')[0], 10);
      if (hour < 12) buckets.MANANA.push(s);
      else if (hour < 19) buckets.TARDE.push(s);
      else buckets.NOCHE.push(s);
    }
    return buckets;
  });

  /**
   * Order of the groups for the @for. Defined here (not inline in the
   * template) because Angular's template parser rejects non-ASCII chars
   * like Ñ inside @for expressions, and Ñ escapes are also not
   * resolved by the parser. We use ASCII-only keys here and the labels
   * include the tilde for the rendered UI.
   */
  readonly groupOrder: ReadonlyArray<{ key: 'MANANA' | 'TARDE' | 'NOCHE'; label: string; icon: string }> = [
    { key: 'MANANA', label: 'Mañana', icon: '☀️' },
    { key: 'TARDE',  label: 'Tarde',  icon: '🌤️' },
    { key: 'NOCHE',  label: 'Noche',  icon: '🌙' },
  ];

  constructor() {
    // Re-fetch when date or provider changes
    queueMicrotask(() => this.fetchSlots());
  }

  refresh(): void {
    this.fetchSlots();
  }

  selectSlot(slot: BookingSlot): void {
    if (slot.total_available <= 0) return;
    this.selectedKey.set(`${slot.date}|${slot.start_time}|${slot.station_id ?? ''}`);
    this.slotSelected.emit(slot);
  }

  formatHour(time: string): string {
    const [hStr, mStr] = time.split(':');
    const h = parseInt(hStr, 10);
    const m = mStr || '00';
    const period = h >= 12 ? 'p. m.' : 'a. m.';
    const h12 = h % 12 || 12;
    return `${h12}:${m} ${period}`;
  }

  /** QUI-1155 pulido: «termina mañana 3:00 a. m.» when the slot ends on a later day. */
  endsOnLabel(slot: BookingSlot): string | null {
    const date = String(slot.date ?? '').slice(0, 10);
    if (!date) return null;
    const endDate = slot.end_date ?? bookingEndDateFor(date, slot.start_time, slot.end_time);
    return endsOnLaterDayLabel(date, endDate, slot.end_time);
  }

  cuposLabel(slot: BookingSlot): string {
    const n = slot.total_available;
    if (this.freeBooking()) return n <= 0 ? 'No disponible' : 'Disponible';
    if (n <= 0) return 'Reservado';
    return `${n} cupo${n === 1 ? '' : 's'}`;
  }

  trackByStartTime(_idx: number, slot: BookingSlot): string {
    return `${slot.date}|${slot.start_time}|${slot.station_id ?? ''}`;
  }

  private fetchSlots(): void {
    const date = this.date();
    if (!date) return;
    this.loading.set(true);
    let params = new HttpParams().set('date_from', date).set('date_to', date);
    const pid = this.providerId();
    if (pid) params = params.set('provider_id', pid.toString());
    const variantId = this.productVariantId();
    if (variantId) params = params.set('product_variant_id', variantId.toString());

    this.http
      .get<any>(
        `${environment.apiUrl}/ecommerce/reservations/availability/${this.productId()}`,
        { params },
      )
      .pipe(map((r) => r.data || r || []))
      .subscribe({
        next: (list: BookingSlot[]) => {
          this.slots.set(list);
          this.loading.set(false);
        },
        error: () => {
          this.slots.set([]);
          this.loading.set(false);
        },
      });
  }
}
