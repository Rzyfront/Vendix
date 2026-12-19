import {
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { startWith } from 'rxjs';
import {
  ModalComponent,
  ButtonComponent,
  InputComponent,
  IconComponent,
} from '../../../../../../../shared/components/index';
import type { IconName } from '../../../../../../../shared/components/icon/icons.registry';
import { Table, OpenTableSessionDto } from '../../interfaces';
import { PosCustomerSelectorComponent } from '../../../../pos/components/pos-customer-selector/pos-customer-selector.component';
import { PosCustomer } from '../../../../pos/models/customer.model';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';

/** QUI-1316 — cómo se identifica la cuenta de la mesa al abrirla. */
export type OpenTableCustomerMode = 'anonymous' | 'customer' | 'alias';

/** Máximo del alias: un nombre breve de referencia (mismo tope que el backend). */
export const TABLE_ALIAS_MAX_LENGTH = 40;

interface CustomerModeOption {
  mode: OpenTableCustomerMode;
  label: string;
  description: string;
  icon: IconName;
  /** Razón visible cuando la tienda no permite la opción; `null` = disponible. */
  blockedReason: string | null;
}

/**
 * Modal for opening a new table session.
 *
 * QUI-1316 — the customer section offers three options side by side:
 *  - «Consumidor final» opens the table anonymously in one click.
 *  - «Buscar cliente» mounts the POS customer selector (search or create).
 *  - «Alias» takes a short reference name (max 40) and opens with Enter.
 *
 * The parent page owns the actual `openSession` call so the resulting session
 * can navigate the user to the detail page.
 */
@Component({
  selector: 'app-open-table-modal',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    IconComponent,
    PosCustomerSelectorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onCancel()"
      [size]="'md'"
      [dialog]="true"
      [title]="'Abrir ' + (table()?.name ?? 'mesa')"
      [subtitle]="'Cuenta editable en tiempo real. Se creará una orden en estado draft.'"
    >
      <form [formGroup]="form" class="space-y-4">
        <div class="table-summary">
          <app-icon name="table" [size]="20"></app-icon>
          <div class="info">
            <strong>{{ table()?.name }}</strong>
            @if (table()?.zone) {
              <span>{{ table()?.zone }}</span>
            }
            @if (table()?.capacity) {
              <span>Capacidad: {{ table()?.capacity }}</span>
            }
          </div>
        </div>

        <app-input
          formControlName="guest_count"
          label="Número de comensales"
          type="number"
          [min]="1"
          [max]="table()?.capacity ?? 20"
          placeholder="Opcional"
          [required]="false"
          customWrapperClass="mt-0"
        />
      </form>

      <!-- QUI-1316: cómo se identifica la cuenta de la mesa. -->
      <div class="customer-block">
        <span class="customer-label" id="open-table-customer-label">
          <app-icon name="user" [size]="16"></app-icon>
          Cliente de la cuenta
        </span>

        <div
          class="mode-options"
          role="radiogroup"
          aria-labelledby="open-table-customer-label"
        >
          @for (opt of modeOptions(); track opt.mode) {
            <button
              type="button"
              role="radio"
              class="mode-card"
              [attr.data-mode]="opt.mode"
              [class.is-selected]="mode() === opt.mode"
              [attr.aria-checked]="mode() === opt.mode"
              [attr.aria-describedby]="
                opt.blockedReason ? 'open-table-reason-' + opt.mode : null
              "
              [disabled]="!!opt.blockedReason || loading()"
              (click)="onSelectMode(opt.mode)"
            >
              <span class="mode-icon" aria-hidden="true">
                <app-icon [name]="opt.icon" [size]="22"></app-icon>
              </span>
              <span class="mode-name">{{ opt.label }}</span>
              <span class="mode-desc">{{ opt.description }}</span>
            </button>
          }
        </div>

        @for (opt of modeOptions(); track opt.mode) {
          @if (opt.blockedReason) {
            <p class="customer-hint" [id]="'open-table-reason-' + opt.mode">
              <app-icon name="lock" [size]="14"></app-icon>
              <span
                ><strong>{{ opt.label }}:</strong> {{ opt.blockedReason }}</span
              >
            </p>
          }
        }

        @switch (mode()) {
          @case ('customer') {
            <div class="mode-panel">
              @if (selectedCustomer(); as c) {
                <div class="customer-chip">
                  <div class="chip-info">
                    <app-icon name="user-check" [size]="16"></app-icon>
                    <span>{{ c.first_name }} {{ c.last_name ?? '' }}</span>
                  </div>
                  <app-button variant="ghost" size="sm" (clicked)="clearCustomer()">
                    Cambiar
                  </app-button>
                </div>
              } @else {
                <app-pos-customer-selector
                  [selectedCustomer]="selectedCustomer()"
                  [allowAnonymous]="false"
                  [initialView]="'search'"
                  (customerSelected)="onCustomerSelected($event)"
                  (customerCleared)="clearCustomer()"
                />
              }
            </div>
          }
          @case ('alias') {
            <div class="mode-panel" (keydown.enter)="onAliasEnter($event)">
              <app-input
                [formControl]="aliasControl"
                label="Alias o cliente de referencia"
                placeholder="Ej.: Señora de rojo, Mesa cumpleaños"
                [maxlength]="aliasMaxLength"
                [helperText]="aliasHelper()"
                customWrapperClass="mt-0"
              />
            </div>
          }
          @default {
            <p class="customer-hint">
              <app-icon name="info" [size]="14"></app-icon>
              <span>Elige cómo identificar la cuenta de la mesa.</span>
            </p>
          }
        }
      </div>

      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="ghost" (clicked)="onCancel()">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          [loading]="loading()"
          [disabled]="!canSubmit()"
          (clicked)="onSubmit()"
        >
          Abrir mesa
        </app-button>
      </div>
    </app-modal>
  `,
  styleUrl: './open-table-modal.component.scss',
})
export class OpenTableModalComponent {
  private readonly settingsFacade = inject(StoreSettingsFacade);

  readonly isOpen = input(false);
  readonly table = input<Table | null>(null);
  readonly loadingInput = input(false, { alias: 'loading' });
  readonly internalLoading = signal(false);
  readonly loading = computed(() => this.loadingInput() || this.internalLoading());

  readonly isOpenChange = output<boolean>();
  readonly open = output<OpenTableSessionDto>();

  readonly aliasMaxLength = TABLE_ALIAS_MAX_LENGTH;

  readonly form = new FormGroup({
    guest_count: new FormControl<number | string | null>(null),
  });
  readonly aliasControl = new FormControl('', {
    nonNullable: true,
    validators: [Validators.maxLength(TABLE_ALIAS_MAX_LENGTH)],
  });
  private readonly aliasValue = toSignal(
    this.aliasControl.valueChanges.pipe(startWith(this.aliasControl.value)),
    { initialValue: '' },
  );
  readonly trimmedAlias = computed(() => (this.aliasValue() ?? '').trim());

  /** Opción elegida; `null` mientras el operador no ha escogido. */
  readonly mode = signal<OpenTableCustomerMode | null>(null);

  /** Cliente seleccionado en «Buscar cliente». */
  readonly selectedCustomer = signal<PosCustomer | null>(null);

  /**
   * Store sale rules, read from the SAME reactive facade the POS uses. They
   * mirror the backend gate in `TableSessionsService.openSession`: a table
   * without a registered customer opens only when
   * `allow_anonymous_sales || (allow_alias_sales && alias)`; otherwise the
   * backend answers 422 `TABLE_SESSION_CUSTOMER_REQUIRED`.
   */
  readonly allowAnonymousSales = computed(
    () => this.settingsFacade.pos()?.allow_anonymous_sales ?? false,
  );
  readonly allowAliasSales = computed(
    () => this.settingsFacade.pos()?.allow_alias_sales ?? false,
  );
  /** Same rule as the backend: the alias counts when either setting allows it. */
  readonly aliasAllowed = computed(
    () => this.allowAnonymousSales() || this.allowAliasSales(),
  );

  readonly modeOptions = computed<CustomerModeOption[]>(() => [
    {
      mode: 'anonymous',
      label: 'Consumidor final',
      description: 'Abre sin cliente, en un clic',
      icon: 'user-x',
      blockedReason: this.allowAnonymousSales()
        ? null
        : 'tu tienda no permite ventas anónimas. Busca o crea un cliente.',
    },
    {
      mode: 'customer',
      label: 'Buscar cliente',
      description: 'Busca o crea un cliente',
      icon: 'search',
      blockedReason: null,
    },
    {
      mode: 'alias',
      label: 'Alias',
      description: 'Solo un nombre breve',
      icon: 'tag',
      blockedReason: this.aliasAllowed()
        ? null
        : 'tu tienda exige un cliente registrado. Para usarlo, activa «Venta con nombre o referencia» en los ajustes del POS.',
    },
  ]);

  readonly aliasHelper = computed(
    () =>
      `${this.trimmedAlias().length}/${TABLE_ALIAS_MAX_LENGTH} · Enter para abrir. No crea un cliente.`,
  );

  /** The footer «Abrir mesa» is ready for the chosen option. */
  readonly canSubmit = computed(() => {
    if (this.loading() || !this.table()) return false;
    switch (this.mode()) {
      case 'anonymous':
        return this.allowAnonymousSales();
      case 'customer':
        return this.customerId() != null;
      case 'alias': {
        const alias = this.trimmedAlias();
        return (
          this.aliasAllowed() &&
          alias.length > 0 &&
          alias.length <= TABLE_ALIAS_MAX_LENGTH
        );
      }
      default:
        return false;
    }
  });

  private readonly customerId = computed<number | null>(() => {
    const id = Number(this.selectedCustomer()?.id);
    return Number.isFinite(id) && id > 0 ? id : null;
  });

  constructor() {
    // Each opening starts clean: no leftover option, client or alias from the
    // previous table.
    effect(() => {
      if (this.isOpen()) {
        untracked(() => this.reset());
      }
    });
  }

  onSelectMode(mode: OpenTableCustomerMode): void {
    if (this.loading()) return;
    this.mode.set(mode);
    // «Consumidor final» no pide nada más: abre la mesa en el mismo clic.
    if (mode === 'anonymous') this.onSubmit();
  }

  onCustomerSelected(customer: PosCustomer): void {
    this.selectedCustomer.set(customer);
  }

  clearCustomer(): void {
    this.selectedCustomer.set(null);
  }

  onAliasEnter(event: Event): void {
    event.preventDefault();
    this.onSubmit();
  }

  onCancel(): void {
    this.reset();
    this.isOpenChange.emit(false);
  }

  onSubmit(): void {
    if (!this.canSubmit()) return;
    const table = this.table()!;
    const rawGuests = this.form.controls.guest_count.value;
    const guests =
      rawGuests == null || rawGuests === '' ? undefined : Number(rawGuests);
    const dto: OpenTableSessionDto = {
      table_id: table.id,
      ...(guests != null && Number.isFinite(guests) ? { guest_count: guests } : {}),
    };
    const mode = this.mode();
    if (mode === 'customer') {
      dto.customer_id = this.customerId()!;
    } else if (mode === 'alias') {
      dto.customer_alias = this.trimmedAlias();
    }
    this.open.emit(dto);
  }

  private reset(): void {
    this.mode.set(null);
    this.selectedCustomer.set(null);
    this.aliasControl.reset('');
    this.form.reset({ guest_count: null });
  }
}
