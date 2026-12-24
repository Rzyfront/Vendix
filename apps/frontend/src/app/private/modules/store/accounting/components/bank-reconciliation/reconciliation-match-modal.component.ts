import { Component, computed, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
} from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';

/** Un movimiento del banco o un registro de Vendix, para escogerlo. */
export interface MatchOption {
  key: string;
  title: string;
  detail: string;
  /** Día calendario `YYYY-MM-DD`. */
  date: string;
  amount: number;
  type: 'credit' | 'debit';
}

const VISIBLE = 60;
const DAY_MS = 86_400_000;

const signedCents = (item: Pick<MatchOption, 'amount' | 'type'>): number =>
  (item.type === 'credit' ? 1 : -1) * Math.round(Number(item.amount) * 100);

/**
 * QUI-1330 — cruza a mano lo elegido (`target`) con una o varias opciones del
 * otro lado. Solo deja confirmar cuando la suma es exacta.
 */
@Component({
  selector: 'vendix-reconciliation-match-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    CurrencyPipe,
    DatePipe,
    FormsModule,
    InputComponent,
    ModalComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      (isOpenChange)="closed.emit()"
      (cancel)="closed.emit()"
      size="lg"
      [title]="title()"
    >
      @let chosen = target();
      <div class="space-y-3">
        <div
          class="flex items-center justify-between gap-3 rounded-xl border border-primary/25 bg-primary/10 px-3 py-2"
        >
          <span class="min-w-0">
            <span class="block truncate text-sm text-text-primary">{{
              chosen.title
            }}</span>
            <span class="block truncate text-xs text-text-secondary">
              {{ chosen.date | date: 'dd/MM/yyyy' : 'UTC' }}
              @if (chosen.detail) {
                · {{ chosen.detail }}
              }
            </span>
          </span>
          <span class="whitespace-nowrap text-sm font-bold text-text-primary">
            {{ chosen.type === 'credit' ? '+' : '-'
            }}{{ chosen.amount | currency: decimals(chosen.amount) }}
          </span>
        </div>

        <app-input
          label="Buscar por nombre, número o valor"
          [ngModel]="search()"
          (ngModelChange)="search.set($event ?? '')"
        ></app-input>

        <ul
          class="max-h-80 divide-y divide-border overflow-y-auto rounded-xl border border-border"
          [attr.aria-label]="listLabel()"
        >
          @for (option of visible(); track option.key) {
            <li>
              <label
                class="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2"
                [class.bg-primary/5]="selected().has(option.key)"
                data-testid="match-option"
              >
                <input
                  type="checkbox"
                  class="h-5 w-5 shrink-0 accent-primary"
                  [checked]="selected().has(option.key)"
                  (change)="toggle(option.key)"
                />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-sm text-text-primary">{{
                    option.title
                  }}</span>
                  <span class="block truncate text-xs text-text-secondary">
                    {{ option.date | date: 'dd/MM/yyyy' : 'UTC' }}
                    @if (option.detail) {
                      · {{ option.detail }}
                    }
                  </span>
                </span>
                <span
                  class="whitespace-nowrap text-sm font-semibold"
                  [class]="
                    option.type === 'credit' ? 'text-success' : 'text-error'
                  "
                >
                  {{ option.type === 'credit' ? '+' : '-'
                  }}{{ option.amount | currency: decimals(option.amount) }}
                </span>
              </label>
            </li>
          } @empty {
            <li class="px-3 py-8 text-center text-sm text-text-secondary">
              Nada para cruzar
            </li>
          }
        </ul>
        @if (hidden() > 0) {
          <p class="text-xs text-text-secondary">
            Hay {{ hidden() }} más. Usa el buscador.
          </p>
        }
      </div>

      <div
        slot="footer"
        class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <p
          class="text-sm font-semibold"
          role="status"
          data-testid="remaining"
          [class]="remaining() === 0 ? 'text-success' : 'text-text-primary'"
        >
          @if (remaining() === 0) {
            Suma exacta
          } @else {
            {{ remaining() > 0 ? 'Falta por explicar' : 'Sobran' }}
            {{ abs(remaining()) | currency: decimals(remaining()) }}
          }
        </p>
        <div class="flex justify-end gap-3">
          <app-button variant="outline" (clicked)="closed.emit()"
            >Cancelar</app-button
          >
          <app-button
            variant="primary"
            [disabled]="busy() || !canConfirm()"
            (clicked)="confirm()"
            >{{ confirmLabel() }}</app-button
          >
        </div>
      </div>
    </app-modal>
  `,
})
export class ReconciliationMatchModalComponent {
  readonly title = input.required<string>();
  readonly listLabel = input('Opciones');
  readonly target = input.required<MatchOption>();
  readonly options = input.required<MatchOption[]>();
  readonly busy = input(false);
  readonly confirmed = output<string[]>();
  readonly closed = output<void>();

  readonly search = signal('');
  readonly selected = signal<ReadonlySet<string>>(new Set());

  /** Primero lo del mismo sentido y más cercano en fecha. */
  private readonly sorted = computed(() => {
    const target = this.target();
    const distance = (option: MatchOption) =>
      Math.abs(Date.parse(option.date) - Date.parse(target.date)) / DAY_MS +
      (option.type === target.type ? 0 : 1000);
    return [...this.options()].sort((a, b) => distance(a) - distance(b));
  });
  private readonly matching = computed(() => {
    const term = this.search().trim().toLowerCase();
    if (!term) return this.sorted();
    const digits = term.replace(/[$.\s]/g, '').replace(',', '.');
    return this.sorted().filter(
      (option) =>
        this.selected().has(option.key) ||
        `${option.title} ${option.detail}`.toLowerCase().includes(term) ||
        (/^\d/.test(digits) && String(option.amount).startsWith(digits)),
    );
  });
  readonly visible = computed(() =>
    this.matching().filter(
      (option, index) => index < VISIBLE || this.selected().has(option.key),
    ),
  );
  readonly hidden = computed(
    () => this.matching().length - this.visible().length,
  );

  /** Lo que falta (positivo) o sobra (negativo) para explicar el valor. */
  readonly remaining = computed(() => {
    const total = signedCents(this.target());
    const sum = this.options()
      .filter((option) => this.selected().has(option.key))
      .reduce((cents, option) => cents + signedCents(option), 0);
    return ((total - sum) * Math.sign(total)) / 100;
  });
  readonly canConfirm = computed(
    () => this.selected().size > 0 && this.remaining() === 0,
  );
  readonly confirmLabel = computed(() => {
    const count = this.selected().size;
    return count > 1 ? `Cruzar ${count}` : 'Cruzar';
  });

  toggle(key: string): void {
    this.selected.update((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  confirm(): void {
    if (this.busy() || !this.canConfirm()) return;
    this.confirmed.emit([...this.selected()]);
  }

  abs(value: number): number {
    return Math.abs(value);
  }

  decimals(value: number): number {
    return Number.isInteger(Number(value)) ? 0 : 2;
  }
}
