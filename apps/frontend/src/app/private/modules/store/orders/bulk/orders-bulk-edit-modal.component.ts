import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { Subscription } from 'rxjs';

import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import {
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  SpinnerComponent,
  type SelectorOption,
} from '../../../../../shared/components/index';
import { storeToday } from '../../../../../shared/utils/date.util';
import type {
  FulfillmentDay,
  FulfillmentSlot,
} from '../../scheduled-orders/interfaces/scheduled-order.interface';
import { ScheduledOrdersApiService } from '../../scheduled-orders/services/scheduled-orders-api.service';
import type {
  BulkOrderEditAction,
  BulkOrderEditChange,
  BulkOrderOptions,
} from './orders-bulk.interface';

const TITLES: Record<BulkOrderEditAction, string> = {
  seller: 'Asignar vendedor',
  carrier: 'Asignar mensajero',
  schedule: 'Cambiar la fecha programada',
  note: 'Agregar una nota interna',
};

/**
 * QUI-1412 — pide el dato del cambio (quién, cuándo o qué nota). No guarda: lo
 * entrega a la página, que abre la vista previa.
 */
@Component({
  selector: 'app-orders-bulk-edit-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, ModalComponent, SelectorComponent, SpinnerComponent],
  template: `
    <app-modal
      [(isOpen)]="modalOpen"
      [title]="title()"
      [subtitle]="
        count() === 1 ? 'Para la orden seleccionada' : 'Para ' + count() + ' órdenes seleccionadas'
      "
      size="md"
      [fullScreenOnMobile]="action() === 'schedule'"
    >
      <div class="flex flex-col gap-3">
        @switch (action()) {
          @case ('seller') {
            <app-selector
              label="Vendedor"
              placeholder="Elige quién vendió"
              [searchable]="true"
              [options]="sellers()"
              [value]="personId()"
              (valueChange)="setPerson($event)"
            />
          }
          @case ('carrier') {
            @if (carriers().length) {
              <app-selector
                label="Mensajero"
                placeholder="Elige el mensajero"
                [searchable]="true"
                [options]="carriers()"
                [value]="personId()"
                (valueChange)="setPerson($event)"
              />
              <label class="flex flex-col gap-1 text-sm font-medium text-text-primary">
                Día de la ruta
                <input
                  type="date"
                  class="min-h-10 rounded-md border border-border bg-background px-3 text-sm font-normal outline-none focus:border-primary"
                  [min]="today()"
                  [value]="routeDate()"
                  (input)="routeDate.set($any($event.target).value)"
                />
              </label>
              <p class="text-xs text-text-secondary">
                Las órdenes quedan en una ruta nueva en borrador.
                {{
                  canCreateNotes()
                    ? 'A las que no tienen remisión se les crea.'
                    : 'Solo entran las que ya tienen remisión: tu usuario no tiene permiso para crearlas.'
                }}
              </p>
            } @else {
              <p class="text-sm text-text-secondary">
                La tienda no tiene mensajeros activos. Dale el rol de repartidor
                a alguien desde Usuarios.
              </p>
            }
          }
          @case ('note') {
            <label class="flex flex-col gap-1 text-sm font-medium text-text-primary">
              Nota
              <textarea
                rows="4"
                maxlength="1000"
                class="rounded-md border border-border bg-background px-3 py-2 text-sm font-normal outline-none focus:border-primary"
                placeholder="Solo la ve el equipo de la tienda"
                [value]="note()"
                (input)="note.set($any($event.target).value)"
              ></textarea>
            </label>
            <p class="text-xs text-text-secondary">
              Se agrega debajo de la nota que cada orden ya tenga.
            </p>
          }
          @case ('schedule') {
            <p class="text-xs text-text-secondary">
              Si la tienda tiene activo el aviso de cambio de entrega, cada
              cliente recibe un mensaje con la nueva fecha.
            </p>
            <label class="flex flex-col gap-1 text-sm font-medium text-text-primary">
              Día
              <input
                type="date"
                class="min-h-10 rounded-md border border-border bg-background px-3 text-sm font-normal outline-none focus:border-primary"
                [min]="today()"
                [value]="slotDate()"
                (input)="loadDay($any($event.target).value)"
              />
            </label>
            @if (loadingDay()) {
              <div class="flex justify-center py-6"><app-spinner /></div>
            } @else if (dayError()) {
              <p class="text-sm text-error">{{ dayError() }}</p>
            } @else if (day(); as current) {
              @if (current.blocked_reason || !current.slots.length) {
                <p class="text-sm text-text-secondary">
                  La tienda no recibe pedidos ese día{{
                    current.exception_reason ? ': ' + current.exception_reason : ''
                  }}.
                </p>
              } @else {
                <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  @for (option of current.slots; track option.start) {
                    <button
                      type="button"
                      class="rounded-xl border px-3 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40"
                      [class]="
                        option.start === slot()?.start
                          ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                          : 'border-border bg-surface text-text-primary'
                      "
                      [disabled]="!option.available"
                      [attr.aria-pressed]="option.start === slot()?.start"
                      (click)="slot.set(option)"
                    >
                      {{ option.local_start }}–{{ option.local_end }}
                      <span class="block text-xs font-normal text-text-secondary">
                        {{
                          option.available
                            ? option.capacity - option.taken + ' cupos'
                            : 'Sin cupo'
                        }}
                      </span>
                    </button>
                  }
                </div>
              }
            }
          }
        }
      </div>

      <div slot="footer" class="flex w-full flex-wrap justify-end gap-2">
        <app-button variant="outline" size="sm" (clicked)="modalOpen.set(false)">
          Cancelar
        </app-button>
        <app-button size="sm" [disabled]="!change()" (clicked)="submit()">
          Ver qué cambia
        </app-button>
      </div>
    </app-modal>
  `,
})
export class OrdersBulkEditModalComponent {
  private readonly scheduledOrders = inject(ScheduledOrdersApiService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly modalOpen = model(false);
  readonly action = input<BulkOrderEditAction | null>(null);
  readonly options = input.required<BulkOrderOptions>();
  readonly count = input(0);
  /** Sin este permiso, el mensajero solo recibe órdenes que ya tienen remisión. */
  readonly canCreateNotes = input.required<boolean>();

  readonly chosen = output<BulkOrderEditChange>();

  readonly personId = signal<number | null>(null);
  readonly routeDate = signal('');
  readonly note = signal('');
  readonly slotDate = signal('');
  readonly day = signal<FulfillmentDay | null>(null);
  readonly slot = signal<FulfillmentSlot | null>(null);
  readonly loadingDay = signal(false);
  readonly dayError = signal('');

  private dayRequest?: Subscription;

  readonly today = computed(() => storeToday(this.settings.timezone()));
  readonly title = computed(() => {
    const action = this.action();
    return action ? TITLES[action] : '';
  });
  readonly sellers = computed<SelectorOption[]>(() =>
    this.options()
      .staff.filter((person) => person.active)
      .map((person) => ({ value: person.id, label: person.name })),
  );
  readonly carriers = computed<SelectorOption[]>(() =>
    this.options().carriers.map((person) => ({
      value: person.id,
      label: person.name,
    })),
  );

  /** El cambio completo, o `null` mientras falte algo por elegir. */
  readonly change = computed<BulkOrderEditChange | null>(() => {
    const person = this.personId();
    const slot = this.slot();
    const note = this.note().trim();
    switch (this.action()) {
      case 'seller':
        return person ? { action: 'seller', seller_user_id: person } : null;
      case 'carrier':
        // Las fechas AAAA-MM-DD se comparan como texto.
        return person && this.routeDate() >= this.today()
          ? {
              action: 'carrier',
              carrier_user_id: person,
              planned_date: this.routeDate(),
            }
          : null;
      case 'schedule':
        return slot
          ? { action: 'schedule', start: slot.start, end: slot.end }
          : null;
      case 'note':
        return note ? { action: 'note', note } : null;
      default:
        return null;
    }
  });

  constructor() {
    // Cada apertura empieza limpia: el dato de antes no se aplica por descuido.
    effect(() => {
      if (!this.modalOpen()) return;
      untracked(() => this.reset());
    });
  }

  setPerson(value: string | number | null): void {
    this.personId.set(value ? Number(value) : null);
  }

  loadDay(date: string): void {
    this.dayRequest?.unsubscribe();
    this.slotDate.set(date);
    this.slot.set(null);
    this.day.set(null);
    this.dayError.set('');
    this.loadingDay.set(!!date);
    if (!date) return;
    this.dayRequest = this.scheduledOrders
      .getAvailability(date, date)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ([day]) => {
          this.day.set(day ?? null);
          this.loadingDay.set(false);
        },
        error: (err: unknown) => {
          this.dayError.set(extractApiErrorMessage(err));
          this.loadingDay.set(false);
        },
      });
  }

  submit(): void {
    const change = this.change();
    if (!change) return;
    this.modalOpen.set(false);
    this.chosen.emit(change);
  }

  private reset(): void {
    this.personId.set(null);
    this.note.set('');
    this.routeDate.set(this.today());
    this.loadDay(this.action() === 'schedule' ? this.today() : '');
  }
}
