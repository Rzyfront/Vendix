import { Component, computed, input, output, signal } from '@angular/core';

import { ButtonComponent } from '../../../../../../shared/components/index';
import {
  CENTRAL_LOSS_NOTE,
  FROM_CENTRAL_LOSS_NOTE,
  LossBearer,
  SERIAL_OPTIONS_NOTE,
  ShortageAction,
  ShortageChoice,
  ShortageDecision,
  ShortageRow,
  asksSerials,
  buildShortageDecisions,
  emptyShortageChoice,
} from './transfer-shortage';

const OPTIONS: Array<{ value: ShortageAction; label: string; hint: string }> = [
  {
    value: 'resend',
    label: 'Lo envían de nuevo',
    hint: 'El origen recibe el aviso y lo manda en este mismo traslado.',
  },
  {
    value: 'in_transit',
    label: 'Viene en camino',
    hint: 'Sigue pendiente: lo confirmas cuando llegue.',
  },
  {
    value: 'returned',
    label: 'Nunca salió',
    hint: 'Vuelve al inventario del origen.',
  },
  {
    value: 'lost',
    label: 'Se perdió o se dañó',
    hint: 'Queda como gasto de quien lo asume.',
  },
];

/**
 * «¿Qué pasa con lo que falta?» (QUI-1452). Por producto o para todos. Nada
 * viene marcado: lo que no se elige sigue pendiente.
 */
@Component({
  selector: 'app-transfer-shortage-form',
  standalone: true,
  imports: [ButtonComponent],
  template: `
    <section
      class="mb-4 p-3 rounded-xl border border-warning/40 bg-warning/5"
      data-testid="shortage-form"
      aria-labelledby="shortage-title"
    >
      <h4
        id="shortage-title"
        class="text-sm font-semibold text-text-primary"
      >
        ¿Qué pasa con lo que falta?
      </h4>
      <p class="text-xs text-text-secondary mt-0.5 mb-3">
        {{ intro() }} Lo que no elijas sigue pendiente.
      </p>

      @if (rows().length > 1) {
        <div class="mb-3">
          <p class="text-xs font-medium text-text-secondary mb-1.5">
            Para todos los productos
          </p>
          <div class="flex flex-wrap gap-2">
            @for (option of options(); track option.value) {
              <button
                type="button"
                class="min-h-[44px] px-3 rounded-lg border border-border bg-surface text-sm text-text-primary hover:border-primary"
                [attr.data-testid]="'shortage-all-' + option.value"
                (click)="chooseAll(option.value)"
              >
                {{ option.label }}
              </button>
            }
          </div>
        </div>
      }

      <div class="space-y-3">
        @for (row of rows(); track row.id) {
          @let choice = choiceOf(row);
          <div class="p-3 rounded-lg border border-border bg-surface">
            <div class="flex items-start justify-between gap-3 mb-2">
              <div class="min-w-0">
                <p class="text-sm font-medium text-text-primary">
                  {{ row.name }}
                </p>
                @if (row.detail) {
                  <p class="text-xs text-text-secondary">{{ row.detail }}</p>
                }
              </div>
              <span class="shrink-0 text-sm font-medium text-warning">
                Faltan {{ row.missing }}
              </span>
            </div>

            <div
              class="grid grid-cols-1 sm:grid-cols-2 gap-2"
              role="group"
              [attr.aria-label]="'Qué pasa con lo que falta de ' + row.name"
            >
              @for (option of options(); track option.value) {
                <button
                  type="button"
                  class="min-h-[44px] px-3 py-2 rounded-lg border text-left"
                  [class]="
                    choice.action === option.value
                      ? 'border-primary bg-primary/10'
                      : 'border-border bg-surface hover:border-primary/50'
                  "
                  [attr.aria-pressed]="choice.action === option.value"
                  [attr.data-testid]="'shortage-' + row.id + '-' + option.value"
                  (click)="toggle(row, option.value)"
                >
                  <span class="block text-sm font-medium text-text-primary">{{
                    option.label
                  }}</span>
                  <span class="block text-xs text-text-secondary">{{
                    option.hint
                  }}</span>
                </button>
              }
            </div>

            @if (choice.action) {
              <label
                class="mt-3 flex items-center gap-2 text-sm text-text-secondary"
              >
                Unidades
                <input
                  type="number"
                  inputmode="numeric"
                  min="1"
                  step="1"
                  [max]="row.missing"
                  class="w-24 h-11 px-2 text-base text-right border border-border rounded-lg bg-surface text-text-primary focus:border-primary outline-none"
                  [attr.data-testid]="'shortage-qty-' + row.id"
                  [value]="choice.quantity"
                  (input)="patch(row, { quantity: +$any($event.target).value })"
                />
                de {{ row.missing }}
              </label>
            }

            @if (choice.action === 'lost') {
              <label class="block mt-3 text-sm text-text-secondary">
                ¿Qué pasó?
                <textarea
                  rows="2"
                  maxlength="500"
                  class="w-full mt-1 px-3 py-2 text-base border border-border rounded-lg bg-surface text-text-primary focus:border-primary outline-none"
                  placeholder="Ej.: se rompió la caja en el camino"
                  [attr.data-testid]="'shortage-reason-' + row.id"
                  [value]="choice.reason"
                  (input)="patch(row, { reason: $any($event.target).value })"
                ></textarea>
              </label>
              @if (!sameStore() && !senderOnly()) {
                <p class="mt-2 mb-1 text-sm text-text-secondary">
                  ¿Quién asume la pérdida?
                </p>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  @for (bearer of bearers(); track bearer.value) {
                    <button
                      type="button"
                      class="min-h-[44px] px-3 rounded-lg border text-sm text-left text-text-primary"
                      [class]="
                        choice.loss_bearer === bearer.value
                          ? 'border-primary bg-primary/10'
                          : 'border-border bg-surface hover:border-primary/50'
                      "
                      [attr.aria-pressed]="choice.loss_bearer === bearer.value"
                      [attr.data-testid]="
                        'shortage-bearer-' + row.id + '-' + bearer.value
                      "
                      (click)="patch(row, { loss_bearer: bearer.value })"
                    >
                      {{ bearer.label }}
                    </button>
                  }
                </div>
              }
              @if (centralNote(row); as note) {
                <p
                  class="mt-2 text-xs text-text-secondary"
                  [attr.data-testid]="'shortage-central-' + row.id"
                >
                  {{ note }}
                </p>
              }
            }

            @if (needsSerials(row)) {
              <p class="mt-3 mb-1 text-sm text-text-secondary">
                ¿Cuáles faltan? ({{ choice.serial_numbers.length }} de
                {{ choice.quantity }})
              </p>
              <p
                class="mb-1 text-xs text-text-secondary"
                [attr.data-testid]="'shortage-serial-note-' + row.id"
              >
                {{ serialNote }}
              </p>
              <div class="max-h-48 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1">
                @for (serial of row.serial_options; track serial) {
                  <label
                    class="flex items-center gap-2 min-h-[44px] px-2 text-sm text-text-primary break-all"
                  >
                    <input
                      type="checkbox"
                      class="w-5 h-5 shrink-0"
                      [checked]="choice.serial_numbers.includes(serial)"
                      (change)="toggleSerial(row, serial)"
                    />
                    {{ serial }}
                  </label>
                }
              </div>
            }
          </div>
        }
      </div>

      @if (error()) {
        <p
          class="text-sm text-error mt-3"
          role="alert"
          data-testid="shortage-error"
        >
          {{ error() }}
        </p>
      }
      <div class="flex flex-wrap justify-end gap-2 mt-3">
        <app-button variant="outline" size="sm" (clicked)="back.emit()"
          >Volver</app-button
        >
        <app-button
          variant="primary"
          size="sm"
          [loading]="isProcessing()"
          data-testid="shortage-confirm"
          (clicked)="confirm()"
          >{{ confirmLabel() }}</app-button
        >
      </div>
    </section>
  `,
})
export class TransferShortageFormComponent {
  readonly rows = input.required<ShortageRow[]>();
  readonly sameStore = input(false);
  /** Tienda que envió: solo responde por lo suyo. */
  readonly senderOnly = input(false);
  readonly senderName = input<string | null | undefined>(null);
  readonly receiverName = input<string | null | undefined>(null);
  /** Lados que son una bodega central, sin tienda. */
  readonly senderCentral = input(false);
  readonly receiverCentral = input(false);
  readonly intro = input('Elige por producto o para todos.');
  readonly confirmLabel = input('Guardar');
  /** Al recibir se puede confirmar sin elegir: todo queda pendiente. */
  readonly allowEmpty = input(false);
  readonly isProcessing = input(false);

  readonly decided = output<ShortageDecision[]>();
  readonly back = output<void>();

  private readonly choices = signal<Record<number, ShortageChoice>>({});
  readonly error = signal<string | null>(null);
  readonly serialNote = SERIAL_OPTIONS_NOTE;

  readonly options = computed(() =>
    this.senderOnly()
      ? OPTIONS.filter((o) => o.value === 'returned' || o.value === 'lost')
      : OPTIONS,
  );
  readonly bearers = computed<Array<{ value: LossBearer; label: string }>>(
    () => [
      {
        value: 'sender',
        label: `La que envía${this.suffix(this.senderName())}`,
      },
      {
        value: 'receiver',
        label: `La que recibe${this.suffix(this.receiverName())}`,
      },
    ],
  );

  choiceOf(row: ShortageRow): ShortageChoice {
    return this.choices()[row.id] ?? emptyShortageChoice(row);
  }

  needsSerials(row: ShortageRow): boolean {
    return asksSerials(row, this.choiceOf(row));
  }

  /** Aviso cuando hay una bodega central: ese gasto puede no quedar en una tienda. */
  centralNote(row: ShortageRow): string | null {
    const bearer =
      this.sameStore() || this.senderOnly()
        ? 'sender'
        : this.choiceOf(row).loss_bearer;
    if (
      (bearer === 'sender' && this.senderCentral()) ||
      (bearer === 'receiver' && this.receiverCentral())
    ) {
      return CENTRAL_LOSS_NOTE;
    }
    return bearer === 'receiver' && this.senderCentral()
      ? FROM_CENTRAL_LOSS_NOTE
      : null;
  }

  toggle(row: ShortageRow, action: ShortageAction): void {
    const current = this.choiceOf(row).action;
    this.patch(row, { action: current === action ? null : action });
  }

  chooseAll(action: ShortageAction): void {
    for (const row of this.rows()) this.patch(row, { action });
  }

  toggleSerial(row: ShortageRow, serial: string): void {
    const chosen = this.choiceOf(row).serial_numbers;
    this.patch(row, {
      serial_numbers: chosen.includes(serial)
        ? chosen.filter((s) => s !== serial)
        : [...chosen, serial],
    });
  }

  patch(row: ShortageRow, change: Partial<ShortageChoice>): void {
    this.error.set(null);
    const next = {
      ...this.choiceOf(row),
      ...(this.senderOnly() ? { loss_bearer: 'sender' as const } : {}),
      ...change,
    };
    this.choices.update((all) => ({ ...all, [row.id]: next }));
  }

  confirm(): void {
    if (this.isProcessing()) return;
    const { decisions, error } = buildShortageDecisions(
      this.rows(),
      this.choices(),
      // Quien envía siempre asume lo suyo: se manda aunque sea la misma tienda.
      this.sameStore() && !this.senderOnly(),
    );
    if (error) {
      this.error.set(error);
      return;
    }
    if (decisions.length === 0 && !this.allowEmpty()) {
      this.error.set('Elige qué pasa con al menos un producto.');
      return;
    }
    this.decided.emit(decisions);
  }

  private suffix(name: string | null | undefined): string {
    return name ? ` (${name})` : '';
  }
}
