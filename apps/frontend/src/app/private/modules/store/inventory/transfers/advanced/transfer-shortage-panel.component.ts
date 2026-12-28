import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';

import {
  ButtonComponent,
  IconComponent,
} from '../../../../../../shared/components/index';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';
import { TransferShortageFormComponent } from './transfer-shortage-form.component';
import {
  CENTRAL_LOSS_NOTE,
  EVENT_LABELS,
  SERIAL_OPTIONS_NOTE,
  ShortageDecision,
  ShortageRow,
  TransferEvent,
  TransferShortageRequest,
  TransferShortageView,
  canDecideShortage,
  personName,
  recoverable,
  recoverableSerials,
  resendSerialOptions,
  rowsMissing,
  shortageRow,
  transferSides,
  transferTotals,
} from './transfer-shortage';

type MissingWere = 'at_origin' | 'lost';

/**
 * Faltantes de un traslado (QUI-1452): decidir qué pasa con lo que no llegó,
 * hacer el envío de ajuste y ver la historia completa con fecha y persona.
 */
@Component({
  selector: 'app-transfer-shortage-panel',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    PanelDatePipe,
    TransferShortageFormComponent,
  ],
  template: `
    @if (transfer(); as t) {
      <!-- Envío de ajuste: le toca a quien envió -->
      @if (requested().length > 0) {
        @if (canResend()) {
          <section
            class="mb-4 p-3 rounded-xl border border-warning/40 bg-warning/5"
            data-testid="shortage-resend"
          >
            <h4 class="text-sm font-semibold text-text-primary">
              Te piden enviar de nuevo lo que faltó
            </h4>
            <p class="text-xs text-text-secondary mt-0.5 mb-3">
              Di dónde estaban y envíalas. El destino las confirma en este mismo
              traslado.
            </p>
            <div class="space-y-3">
              @for (row of requested(); track row.id) {
                <div class="p-3 rounded-lg border border-border bg-surface">
                  <div class="flex items-start justify-between gap-3 mb-2">
                    <div class="min-w-0">
                      <p class="text-sm font-medium text-text-primary">
                        {{ row.name }}
                      </p>
                      @if (row.detail) {
                        <p class="text-xs text-text-secondary">
                          {{ row.detail }}
                        </p>
                      }
                    </div>
                    <label
                      class="shrink-0 flex items-center gap-2 text-sm text-text-secondary"
                    >
                      Envías
                      <input
                        type="number"
                        inputmode="numeric"
                        min="0"
                        step="1"
                        [max]="row.missing"
                        class="w-20 h-11 px-2 text-base text-right border border-border rounded-lg bg-surface text-text-primary focus:border-primary outline-none"
                        [attr.data-testid]="'resend-qty-' + row.id"
                        [value]="resendQty()[row.id] ?? row.missing"
                        (input)="
                          setResendQty(row.id, +$any($event.target).value)
                        "
                      />
                      de {{ row.missing }}
                    </label>
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    @for (option of origins(); track option.value) {
                      <button
                        type="button"
                        class="min-h-[44px] px-3 py-2 rounded-lg border text-left"
                        [class]="
                          missingWere()[row.id] === option.value
                            ? 'border-primary bg-primary/10'
                            : 'border-border bg-surface hover:border-primary/50'
                        "
                        [attr.aria-pressed]="
                          missingWere()[row.id] === option.value
                        "
                        [attr.data-testid]="
                          'resend-' + row.id + '-' + option.value
                        "
                        (click)="setMissingWere(row.id, option.value)"
                      >
                        <span
                          class="block text-sm font-medium text-text-primary"
                          >{{ option.label }}</span
                        >
                        <span class="block text-xs text-text-secondary">{{
                          option.hint
                        }}</span>
                      </button>
                    }
                  </div>
                  @if (serialsToChoose(row); as options) {
                    @if (options.length > 0) {
                      <p class="mt-3 mb-1 text-sm text-text-secondary">
                        ¿Cuáles se perdieron? ({{ chosenSerials(row).length }} de
                        {{ resendQuantity(row) }})
                      </p>
                      <p class="mb-1 text-xs text-text-secondary">
                        {{ serialNote }}
                      </p>
                      <div
                        class="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1"
                        [attr.data-testid]="'resend-serials-' + row.id"
                      >
                        @for (serial of options; track serial) {
                          <label
                            class="flex items-center gap-2 min-h-[44px] px-2 text-sm text-text-primary break-all"
                          >
                            <input
                              type="checkbox"
                              class="w-5 h-5 shrink-0"
                              [checked]="chosenSerials(row).includes(serial)"
                              (change)="toggleResendSerial(row, serial)"
                            />
                            {{ serial }}
                          </label>
                        }
                      </div>
                    }
                  }
                </div>
              }
            </div>
            @if (resendError()) {
              <p class="text-sm text-error mt-3" role="alert">
                {{ resendError() }}
              </p>
            }
            <div class="flex justify-end mt-3">
              <app-button
                variant="primary"
                size="sm"
                [loading]="isProcessing()"
                data-testid="resend-confirm"
                (clicked)="confirmResend()"
              >
                <app-icon slot="icon" name="truck" [size]="14" />
                Enviar lo que faltó
              </app-button>
            </div>
          </section>
        } @else {
          <p
            class="mb-4 flex items-start gap-2 rounded-xl border border-info/30 bg-info/10 px-3 py-2 text-sm text-text-primary"
            data-testid="shortage-waiting"
          >
            <app-icon name="info" [size]="16" class="text-info shrink-0 mt-0.5" />
            Se pidió enviar de nuevo {{ requestedUnits() }} unidad(es). Cuando
            lleguen, regístralas con Recibir.
          </p>
        }
      }

      <!-- Decidir qué pasa con lo que falta -->
      @if (deciding()) {
        <app-transfer-shortage-form
          [rows]="missingRows()"
          [sameStore]="sides().sameStore"
          [senderOnly]="senderOnly()"
          [senderName]="t.from_location?.name"
          [receiverName]="t.to_location?.name"
          [senderCentral]="t.from_location?.store_id == null"
          [receiverCentral]="t.to_location?.store_id == null"
          [isProcessing]="isProcessing()"
          (decided)="onDecided($event)"
          (back)="deciding.set(false)"
        />
      } @else if (canDecide()) {
        <div class="mb-4 flex justify-end">
          <app-button
            variant="outline"
            size="sm"
            data-testid="shortage-open"
            (clicked)="deciding.set(true)"
          >
            <app-icon slot="icon" name="alert-triangle" [size]="14" />
            Decidir qué pasa con lo que falta ({{ totals().pending }})
          </app-button>
        </div>
      }

      <!-- Historia: qué se envió, llegó, se reenvió, volvió o se perdió -->
      @if (events().length > 0) {
        <section
          class="mb-4 p-3 bg-surface-secondary rounded-xl border border-border"
          data-testid="shortage-history"
        >
          <h4 class="text-sm font-medium text-text-secondary mb-2">
            Historia de las unidades
          </h4>
          <p class="flex flex-wrap gap-x-4 gap-y-1 text-sm mb-3">
            @for (total of totalRows(); track total.label) {
              <span class="text-text-secondary"
                >{{ total.label }}
                <strong class="text-text-primary">{{
                  total.value
                }}</strong></span
              >
            }
          </p>
          <ol class="space-y-3">
            @if (t.dispatched_at) {
              <li class="text-sm">
                <p class="text-text-primary font-medium">Enviado</p>
                <p class="text-xs text-text-secondary">
                  {{ t.dispatched_at | panelDate: 'dd/MM/yyyy HH:mm' }}
                  @if (dispatcherName()) {
                    · {{ dispatcherName() }}
                  }
                </p>
              </li>
            }
            @for (event of events(); track event.id) {
              <li class="text-sm">
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <p class="text-text-primary">
                      <span class="font-medium">{{
                        labels[event.event_type]
                      }}</span>
                      · {{ event.quantity }} de {{ itemName(event) }}
                    </p>
                    <p class="text-xs text-text-secondary">
                      {{ event.created_at | panelDate: 'dd/MM/yyyy HH:mm' }}
                      @if (person(event)) {
                        · {{ person(event) }}
                      }
                      @if (event.dispatch_note) {
                        · Remisión {{ event.dispatch_note.dispatch_number }}
                      }
                    </p>
                    @if (event.event_type === 'lost' && !sides().sameStore) {
                      <p class="text-xs text-text-secondary">
                        La asume {{ bearerName(event) }}
                      </p>
                    }
                    @if (event.reason) {
                      <p class="text-xs text-text-secondary">
                        {{ event.reason }}
                      </p>
                    }
                    @if (event.serial_numbers?.length) {
                      <p class="text-xs text-text-secondary break-all">
                        Seriales: {{ event.serial_numbers?.join(', ') }}
                      </p>
                    }
                  </div>
                  @if (canRecover() && left(event) > 0 && recovering() !== event.id) {
                    <app-button
                      variant="outline"
                      size="sm"
                      [attr.data-testid]="'recover-open-' + event.id"
                      (clicked)="openRecover(event)"
                      >Llegó después</app-button
                    >
                  }
                </div>
                @if (recovering() === event.id) {
                  <div
                    class="mt-2 p-3 rounded-lg border border-border bg-surface"
                  >
                    <p class="text-xs text-text-secondary mb-2">
                      Entra al inventario del destino y se corrige el gasto de
                      la pérdida.
                    </p>
                    @if (event.serial_numbers?.length) {
                      @for (serial of serialsLeft(event); track serial) {
                        <label
                          class="flex items-center gap-2 min-h-[44px] text-sm text-text-primary break-all"
                        >
                          <input
                            type="checkbox"
                            class="w-5 h-5 shrink-0"
                            [checked]="recoverSerials().includes(serial)"
                            (change)="toggleRecoverSerial(serial)"
                          />
                          {{ serial }}
                        </label>
                      }
                    } @else {
                      <label
                        class="flex items-center gap-2 text-sm text-text-secondary"
                      >
                        Llegaron
                        <input
                          type="number"
                          inputmode="numeric"
                          min="1"
                          step="1"
                          [max]="left(event)"
                          class="w-20 h-11 px-2 text-base text-right border border-border rounded-lg bg-surface text-text-primary focus:border-primary outline-none"
                          [attr.data-testid]="'recover-qty-' + event.id"
                          [value]="recoverQty()"
                          (input)="recoverQty.set(+$any($event.target).value)"
                        />
                        de {{ left(event) }}
                      </label>
                    }
                    @if (recoverError()) {
                      <p class="text-sm text-error mt-2" role="alert">
                        {{ recoverError() }}
                      </p>
                    }
                    <div class="flex flex-wrap justify-end gap-2 mt-3">
                      <app-button
                        variant="outline"
                        size="sm"
                        (clicked)="recovering.set(null)"
                        >Volver</app-button
                      >
                      <app-button
                        variant="primary"
                        size="sm"
                        [loading]="isProcessing()"
                        [attr.data-testid]="'recover-confirm-' + event.id"
                        (clicked)="confirmRecover(event)"
                        >Registrar llegada</app-button
                      >
                    </div>
                  </div>
                }
              </li>
            }
          </ol>
        </section>
      }
    }
  `,
})
export class TransferShortagePanelComponent {
  readonly transfer = input<TransferShortageView | null>(null);
  readonly surface = input<'store' | 'organization'>('store');
  readonly currentStoreId = input<number | null>(null);
  readonly isProcessing = input(false);
  /** Permisos de la superficie: decidir y recibir, o enviar. */
  readonly allowDecide = input(true);
  readonly allowResend = input(true);

  readonly request = output<TransferShortageRequest>();

  readonly labels = EVENT_LABELS;
  readonly serialNote = SERIAL_OPTIONS_NOTE;
  readonly origins = computed<
    Array<{ value: MissingWere; label: string; hint: string }>
  >(() => [
    {
      value: 'at_origin',
      label: 'No habían salido',
      hint: 'Seguían en tu bodega. Ya estaban descontadas: no se descuentan otra vez.',
    },
    {
      value: 'lost',
      label: 'Salieron y se perdieron',
      hint:
        this.transfer()?.from_location?.store_id == null
          ? `Salen otras de la bodega. ${CENTRAL_LOSS_NOTE}`
          : 'Envías otras de tu inventario y las perdidas quedan como gasto tuyo.',
    },
  ]);

  readonly deciding = signal(false);
  readonly resendQty = signal<Record<number, number>>({});
  readonly missingWere = signal<Record<number, MissingWere>>({});
  readonly resendSerials = signal<Record<number, string[]>>({});
  readonly resendError = signal<string | null>(null);
  readonly recovering = signal<number | null>(null);
  readonly recoverQty = signal(1);
  readonly recoverSerials = signal<string[]>([]);
  readonly recoverError = signal<string | null>(null);

  readonly sides = computed(() => {
    const t = this.transfer();
    return t
      ? transferSides(t, this.surface(), this.currentStoreId())
      : { sameStore: true, isSender: false, isReceiver: false };
  });
  readonly senderOnly = computed(() => !this.sides().isReceiver);
  readonly events = computed(
    () => this.transfer()?.stock_transfer_events ?? [],
  );
  readonly missingRows = computed(() =>
    rowsMissing(this.transfer()?.stock_transfer_items ?? []),
  );
  readonly totals = computed(() =>
    transferTotals(this.transfer()?.stock_transfer_items ?? []),
  );
  readonly totalRows = computed(() => {
    const t = this.totals();
    return [
      { label: 'Enviado', value: t.sent },
      { label: 'Recibido', value: t.received },
      { label: 'Reenviado', value: t.resent },
      { label: 'Devuelto', value: t.returned },
      { label: 'Perdido', value: t.lost },
      { label: 'Pendiente', value: t.pending },
    ];
  });
  readonly canDecide = computed(
    () =>
      this.allowDecide() &&
      (this.sides().isReceiver || this.sides().isSender) &&
      canDecideShortage(this.transfer()),
  );
  readonly requested = computed(() =>
    canDecideShortage(this.transfer())
      ? (this.transfer()?.stock_transfer_items ?? [])
          .filter((item) => Number(item.quantity_resend_requested ?? 0) > 0)
          .map((item) =>
            shortageRow(item, Number(item.quantity_resend_requested)),
          )
      : [],
  );
  readonly requestedUnits = computed(() =>
    this.requested().reduce((sum, row) => sum + row.missing, 0),
  );
  readonly canResend = computed(
    () => this.allowResend() && this.sides().isSender,
  );
  readonly canRecover = computed(
    () => this.allowDecide() && this.sides().isReceiver,
  );
  readonly dispatcherName = computed(() =>
    personName(this.transfer()?.dispatcher),
  );

  constructor() {
    // Otro traslado, o el mismo recargado tras una acción: formularios cerrados.
    effect(() => {
      this.transfer();
      untracked(() => {
        this.deciding.set(false);
        this.resendQty.set({});
        this.missingWere.set({});
        this.resendSerials.set({});
        this.resendError.set(null);
        this.recovering.set(null);
      });
    });
  }

  readonly left = recoverable;

  serialsLeft(event: TransferEvent): string[] {
    return recoverableSerials(event, this.events());
  }

  person(event: TransferEvent): string {
    return personName(event.created_by);
  }

  itemName(event: TransferEvent): string {
    const item = this.transfer()?.stock_transfer_items.find(
      (i) => i.id === event.stock_transfer_item_id,
    );
    if (!item) return 'un producto';
    const { name, detail } = shortageRow(item, 0);
    return detail ? `${name} (${detail})` : name;
  }

  bearerName(event: TransferEvent): string {
    const t = this.transfer();
    return event.loss_bearer === 'receiver'
      ? `quien recibe (${t?.to_location?.name ?? 'destino'})`
      : `quien envía (${t?.from_location?.name ?? 'origen'})`;
  }

  onDecided(shortages: ShortageDecision[]): void {
    this.request.emit({ path: 'shortages', body: { shortages } });
  }

  setResendQty(id: number, quantity: number): void {
    this.resendError.set(null);
    this.resendQty.update((all) => ({ ...all, [id]: quantity }));
  }

  setMissingWere(id: number, value: MissingWere): void {
    this.resendError.set(null);
    this.missingWere.update((all) => ({ ...all, [id]: value }));
  }

  resendQuantity(row: ShortageRow): number {
    return this.resendQty()[row.id] ?? row.missing;
  }

  /** Vacío: no hay nada que elegir (o el servidor ya sabe cuáles son). */
  serialsToChoose(row: ShortageRow): string[] {
    return this.missingWere()[row.id] === 'lost'
      ? resendSerialOptions(row, this.resendQuantity(row), this.events())
      : [];
  }

  /** Solo las que siguen a la vista: al cambiar la cantidad cambian las opciones. */
  chosenSerials(row: ShortageRow): string[] {
    const options = this.serialsToChoose(row);
    return (this.resendSerials()[row.id] ?? []).filter((serial) =>
      options.includes(serial),
    );
  }

  toggleResendSerial(row: ShortageRow, serial: string): void {
    this.resendError.set(null);
    const chosen = this.chosenSerials(row);
    this.resendSerials.update((all) => ({
      ...all,
      [row.id]: chosen.includes(serial)
        ? chosen.filter((s) => s !== serial)
        : [...chosen, serial],
    }));
  }

  confirmResend(): void {
    if (this.isProcessing()) return;
    const items: Extract<
      TransferShortageRequest,
      { path: 'resend' }
    >['body']['items'] = [];
    for (const row of this.requested()) {
      const quantity = this.resendQuantity(row);
      if (quantity === 0) continue;
      if (
        !Number.isInteger(quantity) ||
        quantity < 0 ||
        quantity > row.missing
      ) {
        this.resendError.set(
          `Revisa la cantidad de ${row.name}: debe estar entre 0 y ${row.missing}.`,
        );
        return;
      }
      const missing_were = this.missingWere()[row.id];
      if (!missing_were) {
        this.resendError.set(`Di dónde estaban las que faltaron de ${row.name}.`);
        return;
      }
      const asksSerials = this.serialsToChoose(row).length > 0;
      const serial_numbers = this.chosenSerials(row);
      if (asksSerials && serial_numbers.length !== quantity) {
        this.resendError.set(
          `Elige ${quantity} serial(es) de ${row.name}: son los que se perdieron.`,
        );
        return;
      }
      items.push({
        id: row.id,
        quantity,
        missing_were,
        expected_requested: row.missing,
        ...(asksSerials ? { serial_numbers } : {}),
      });
    }
    if (items.length === 0) {
      this.resendError.set('Escribe cuántas vas a enviar.');
      return;
    }
    this.request.emit({ path: 'resend', body: { items } });
  }

  openRecover(event: TransferEvent): void {
    this.recoverQty.set(recoverable(event));
    this.recoverSerials.set([]);
    this.recoverError.set(null);
    this.recovering.set(event.id);
  }

  toggleRecoverSerial(serial: string): void {
    this.recoverError.set(null);
    this.recoverSerials.update((all) =>
      all.includes(serial)
        ? all.filter((s) => s !== serial)
        : [...all, serial],
    );
  }

  confirmRecover(event: TransferEvent): void {
    if (this.isProcessing()) return;
    const serialized = (event.serial_numbers?.length ?? 0) > 0;
    const serial_numbers = this.recoverSerials();
    const quantity = serialized ? serial_numbers.length : this.recoverQty();
    const max = recoverable(event);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > max) {
      this.recoverError.set(
        serialized
          ? `Elige cuáles llegaron (hasta ${max}).`
          : `Escribe una cantidad entre 1 y ${max}.`,
      );
      return;
    }
    this.request.emit({
      path: 'recover-loss',
      body: {
        items: [
          {
            event_id: event.id,
            quantity,
            expected_outstanding: max,
            ...(serialized ? { serial_numbers } : {}),
          },
        ],
      },
    });
  }
}
