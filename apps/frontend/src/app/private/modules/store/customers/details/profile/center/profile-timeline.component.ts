import { Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import {
  CrmNoteKind,
  CrmTimelineItem,
  CrmTimelineFilter,
  personName,
} from '../../../crm/shared/crm.interface';
import {
  CRM_SHORT_DATE_TIME,
  CRM_TIMELINE_META,
  timelineStatusLabel,
} from '../../../crm/shared/crm.utils';
import {
  CustomerSectionComponent,
  CustomerSectionEmptyComponent,
} from '../../../components/customer-section/customer-section.component';
import { CustomerProfileStore } from '../customer-profile.store';

/** Same chip for the filters as the rest of the profile. */
const CHIP =
  'inline-flex h-8 max-w-full items-center gap-1 rounded-full border px-3 text-xs font-semibold';

/**
 * Filters offered, in order. Messages are split by channel: Correos, WhatsApp,
 * Notas (with the Bandeja internal notes) and Otros mensajes (SMS…), so every
 * message is reachable by some filter. «Facturas» and «Reservas» follow the
 * rules of their tabs (r5 H3). PQR is not offered: `support_tickets` belongs
 * to a store but has no link to a customer, only the requester's email
 * (QUI-1219, see PARA RAFAEL).
 */
const FILTER_TYPES: CrmTimelineFilter[] = [
  'note',
  'email',
  'whatsapp',
  'other_message',
  'activity',
  'task',
  'order',
  'payment',
  'invoice',
  'booking',
  'quotation',
  'segment',
];

const ACTIVITY_LABEL: Record<CrmNoteKind, string> = {
  call: 'Llamada',
  meeting: 'Reunión',
  visit: 'Visita',
  other: 'Actividad',
  note: 'Actividad',
};
const ACTIVITY_ICON: Record<CrmNoteKind, string> = {
  call: 'phone',
  meeting: 'users',
  visit: 'map-pin',
  other: 'activity',
  note: 'activity',
};
const MESSAGE_ICON: Record<string, string> = {
  email: 'mail',
  whatsapp: 'message-circle',
  internal_note: 'sticky-note',
};

/**
 * Center zone of the profile (QUI-1219 S4), bottom: the unified timeline with
 * its filters and the pinned notes. State lives in the shared CustomerProfileStore.
 * QUI-1254: a note written in the inbox says «Desde la Bandeja» and opens
 * its conversation; without `store:crm_inbox:read` it only names its origin
 * (the inbox would answer 403).
 */
@Component({
  selector: 'app-customer-profile-timeline',
  standalone: true,
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonComponent,
    CurrencyPipe,
    IconComponent,
    SpinnerComponent,
    CustomerSectionComponent,
    CustomerSectionEmptyComponent,
  ],
  template: `
    <app-customer-section title="Línea de tiempo" icon="history">
      <div class="mb-4 flex flex-wrap gap-2" role="group" aria-label="Filtrar línea de tiempo">
        <button
          type="button"
          [class]="filterChip(!store.types().length)"
          [attr.aria-pressed]="!store.types().length"
          (click)="store.setTypes([])"
        >
          Todo
        </button>
        @for (type of filterTypes(); track type) {
          <button
            type="button"
            [class]="filterChip(store.types().includes(type))"
            [attr.aria-pressed]="store.types().includes(type)"
            (click)="store.toggleType(type)"
          >
            <app-icon [name]="meta(type).icon" [size]="12"></app-icon>
            {{ meta(type).label }}
          </button>
        }
      </div>

      @if (pinnedNotes().length) {
        <ul class="mb-4 flex flex-col gap-2" role="list" aria-label="Notas fijadas">
          @for (note of pinnedNotes(); track note.id) {
            <li class="rounded-xl border border-primary/25 bg-primary/5 p-3">
              <div class="mb-1 flex items-center justify-between gap-2 text-xs text-text-secondary">
                <span class="inline-flex items-center gap-1">
                  <app-icon name="pin" [size]="12"></app-icon>
                  <span class="font-semibold">Fijada</span>
                  · {{ name(note.created_by) || 'Alguien del equipo' }} · {{ dateTime(note.created_at) }}
                </span>
                @if (store.canUpdate()) {
                  <button
                    type="button"
                    class="text-xs font-semibold text-primary hover:underline"
                    (click)="store.togglePin(note)"
                  >
                    Desfijar
                  </button>
                }
              </div>
              <p class="whitespace-pre-line text-sm text-text-primary">{{ note.body }}</p>
              @if (note.source_conversation_id) {
                @if (store.canReadInbox()) {
                  <a
                    class="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                    routerLink="/admin/customers/inbox"
                    [queryParams]="{ c: note.source_conversation_id }"
                    [attr.data-testid]="'pinned-note-inbox-' + note.id"
                  >
                    <app-icon name="inbox" [size]="12"></app-icon>
                    Desde la Bandeja
                  </a>
                } @else {
                  <span
                    class="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-text-secondary"
                    [attr.data-testid]="'pinned-note-inbox-' + note.id"
                  >
                    <app-icon name="inbox" [size]="12"></app-icon>
                    Desde la Bandeja
                  </span>
                }
              }
            </li>
          }
        </ul>
      }

      @if (store.timelineError()) {
        <p class="mb-2 text-sm text-error" role="alert">{{ store.timelineError() }}</p>
      }
      <ol class="flex flex-col gap-3">
        @for (item of store.timeline(); track item.type + '-' + item.ref.id + '-' + item.at) {
          <li class="flex gap-3">
            <span
              class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary"
              aria-hidden="true"
            >
              <app-icon [name]="icon(item)" [size]="14"></app-icon>
            </span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-baseline justify-between gap-2">
                <span class="text-sm font-semibold text-text-primary">
                  @if (item.type === 'message' && item.channel !== 'loyalty_card') {
                    <a class="hover:underline" routerLink="/admin/customers/inbox" [queryParams]="{ c: item.ref.id }">{{ item.title }}</a>
                  } @else {
                    {{ item.title }}
                  }
                </span>
                <span class="text-xs text-text-secondary">{{ dateTime(item.at) }}</span>
              </div>
              <div class="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                @if (activityLabel(item); as label) {
                  <app-badge variant="info" size="xs">{{ label }}</app-badge>
                }
                @if (timelineStatus(item); as label) {
                  <app-badge variant="neutral" size="xs">{{ label }}</app-badge>
                }
                @if (item.amount !== null) {
                  <span class="font-bold">{{ +item.amount | currency }}</span>
                }
                @if (item.actor) {
                  <span>· {{ name(item.actor) }}</span>
                }
                @if (item.due_at) {
                  <span>· Vence {{ storeDateTime(item.due_at) }}</span>
                }
                @if (item.type === 'note' && item.source_conversation_id) {
                  @if (store.canReadInbox()) {
                    <a
                      class="inline-flex items-center gap-1 font-semibold text-primary hover:underline"
                      routerLink="/admin/customers/inbox"
                      [queryParams]="{ c: item.source_conversation_id }"
                      [attr.data-testid]="'note-inbox-' + item.ref.id"
                    >
                      <app-icon name="inbox" [size]="12"></app-icon>
                      Desde la Bandeja
                    </a>
                  } @else {
                    <span
                      class="inline-flex items-center gap-1 font-semibold"
                      [attr.data-testid]="'note-inbox-' + item.ref.id"
                    >
                      <app-icon name="inbox" [size]="12"></app-icon>
                      Desde la Bandeja
                    </span>
                  }
                }
              </div>
              @if (item.summary) {
                <p class="mt-1 whitespace-pre-line text-sm text-text-secondary">{{ item.summary }}</p>
              }
              @if (item.type === 'note' && store.canUpdate() && !pinnedIds().has(item.ref.id)) {
                <button
                  type="button"
                  class="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                  [attr.data-testid]="'pin-note-' + item.ref.id"
                  (click)="store.setPinned(item.ref.id, true)"
                >
                  <app-icon name="pin" [size]="12"></app-icon>
                  Fijar
                </button>
              }
            </div>
          </li>
        } @empty {
          @if (!store.timelineLoading()) {
            <app-customer-section-empty icon="history" text="Sin actividad todavía."></app-customer-section-empty>
          }
        }
      </ol>
      @if (store.timelineLoading()) {
        <div class="flex justify-center py-4"><app-spinner size="sm"></app-spinner></div>
      } @else if (store.nextBefore()) {
        <div class="mt-4 flex justify-center">
          <app-button variant="outline" size="sm" (clicked)="store.loadTimeline(false)">Cargar más</app-button>
        </div>
      }
    </app-customer-section>
  `,
})
export class CustomerProfileTimelineComponent {
  protected readonly store = inject(CustomerProfileStore);
  private readonly settings = inject(StoreSettingsFacade);

  protected readonly filterTypes = computed(() =>
    FILTER_TYPES.filter(
      (type) =>
        (type !== 'invoice' || this.store.canReadInvoices()) &&
        (type !== 'booking' || this.store.offersBookings()),
    ),
  );
  protected readonly pinnedNotes = computed(() => this.store.notes().filter((note) => note.is_pinned));
  /** Notes already pinned: the timeline offers «Fijar» on the others (r2 H7). */
  protected readonly pinnedIds = computed(() => new Set(this.pinnedNotes().map((note) => note.id)));

  protected readonly name = personName;
  /**
   * Every date of the timeline in the store time zone (r2 H11), with the
   * short look of the CRM (`formatDateTime`), so «Vence» and the event date
   * never disagree for someone browsing from another zone.
   */
  protected readonly dateTime = (value: string) =>
    formatPanelDateTime(value, this.settings.timezone(), CRM_SHORT_DATE_TIME);
  protected readonly timelineStatus = timelineStatusLabel;
  /** Store time zone (QUI-1221: due date of a task in the activity). */
  protected readonly storeDateTime = (value: string) =>
    formatPanelDateTime(value, this.settings.timezone());

  protected meta(type: CrmTimelineFilter) {
    return CRM_TIMELINE_META[type];
  }

  protected icon(item: CrmTimelineItem): string {
    if (item.type === 'message') {
      return MESSAGE_ICON[item.channel ?? ''] ?? 'message-circle';
    }
    if (item.type === 'activity') {
      return ACTIVITY_ICON[item.activity_kind ?? 'other'] ?? 'activity';
    }
    return CRM_TIMELINE_META[item.type].icon;
  }

  protected activityLabel(item: CrmTimelineItem): string | null {
    if (item.type !== 'activity') return null;
    return ACTIVITY_LABEL[item.activity_kind ?? 'other'] ?? 'Actividad';
  }

  protected filterChip(active: boolean): string {
    return `${CHIP} ${
      active
        ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
        : 'border-border text-text-secondary hover:bg-primary/5'
    }`;
  }
}
