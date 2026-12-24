import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import {
  OptionDeltaParts,
  optionUnitDelta,
  sumOptionDeltaParts,
} from '../../../../../shared/utils/option-pricing.util';
import { TableContextService } from '../../services/table-context.service';
import {
  CartOptionSelection,
  EcommerceProductOptionGroup,
  EcommerceProductOptionsService,
} from '../../services/ecommerce-product-options.service';

/** Estado que el padre necesita para habilitar el botón y armar la línea. */
export interface ProductOptionSelectorState {
  /** El producto tiene grupos de adiciones aplicables. */
  hasGroups: boolean;
  /** Todas las reglas (mínimo, máximo, obligatorio) se cumplen. */
  valid: boolean;
  /** Mensaje del primer grupo pendiente, p. ej. "Elige 1 opción en Cubierta". */
  hint: string | null;
  /** Selección a enviar con la línea; null si no hay grupos o no eligió nada. */
  selection: CartOptionSelection | null;
}

export const EMPTY_OPTION_STATE: ProductOptionSelectorState = {
  hasGroups: false,
  valid: true,
  hint: null,
  selection: null,
};

export const OPTION_GROUPS_LOAD_FAILED_MESSAGE =
  'No pudimos cargar las adiciones de este producto. Reintenta para agregarlo.';

/** Sin saber los grupos no se puede agregar: bloquea igual que un obligatorio pendiente. */
const LOAD_FAILED_STATE: ProductOptionSelectorState = {
  hasGroups: true,
  valid: false,
  hint: OPTION_GROUPS_LOAD_FAILED_MESSAGE,
  selection: null,
};

/** En la mesa no hay pago que frene la línea: se espera a conocer los grupos. */
const LOADING_STATE: ProductOptionSelectorState = {
  hasGroups: true,
  valid: false,
  hint: null,
  selection: null,
};

/**
 * Selector de adiciones (grupos de opciones) de un producto en la tienda en
 * línea. Si el endpoint no devuelve grupos no pinta nada, así el detalle y la
 * vista rápida quedan exactamente como antes. En la mesa (QR) funciona igual
 * cuando el comensal pide a la cuenta abierta; en los demás modos de mesa no se
 * puede pedir y no se cargan.
 */
@Component({
  selector: 'app-product-option-selector',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (loadFailed()) {
      <div class="pos-options" role="alert">
        <p class="pos-options__hint">{{ loadFailedMessage }}</p>
        <button
          type="button"
          class="pos-options__retry"
          [disabled]="loading()"
          (click)="load()"
        >
          {{ loading() ? 'Cargando…' : 'Reintentar' }}
        </button>
      </div>
    } @else if (groups().length > 0) {
      <section class="pos-options" aria-label="Adiciones">
        @for (group of groups(); track group.id) {
          <fieldset class="pos-group">
            <legend class="pos-group__title">
              {{ group.name }}
              <span class="pos-group__rule">{{ ruleLabel(group) }}</span>
            </legend>
            <div class="pos-group__options">
              @for (opt of group.options; track opt.id) {
                <label
                  class="pos-option"
                  [class.pos-option--selected]="isSelected(opt.id)"
                  [class.pos-option--disabled]="isBlocked(group, opt.id)"
                >
                  <input
                    [type]="isRadio(group) ? 'radio' : 'checkbox'"
                    [name]="'opt-group-' + group.id"
                    [checked]="isSelected(opt.id)"
                    [disabled]="isBlocked(group, opt.id)"
                    (change)="toggle(group, opt.id)"
                  />
                  <span class="pos-option__name">{{ opt.name }}</span>
                  @if (delta(opt.price_delta) !== 0) {
                    <span class="pos-option__price"
                      >+{{ money(delta(opt.price_delta)) }}</span
                    >
                  }
                </label>
              }
            </div>
          </fieldset>
        }
        @if (state().hint; as hint) {
          <p class="pos-options__hint" role="status">{{ hint }}</p>
        } @else if (totalDelta() > 0) {
          <p class="pos-options__total">
            Adiciones: +{{ money(totalDelta()) }}
          </p>
        }
      </section>
    }
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .pos-options {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
        margin: 0.75rem 0;
      }
      .pos-group {
        border: 0;
        padding: 0;
        margin: 0;
        min-width: 0;
      }
      .pos-group__title {
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
        padding: 0;
        margin-bottom: 0.4rem;
      }
      .pos-group__rule {
        margin-left: 0.4rem;
        font-size: var(--fs-xs);
        font-weight: var(--fw-regular);
        color: var(--color-text-secondary);
      }
      .pos-group__options {
        display: flex;
        flex-direction: column;
        gap: 0.35rem;
      }
      .pos-option {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.5rem 0.75rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-surface, var(--color-background));
        cursor: pointer;
        font-size: var(--fs-sm);
        color: var(--color-text-primary);
        transition: border-color var(--transition-fast);
      }
      .pos-option--selected {
        border-color: var(--color-primary);
        background: var(--color-primary-light);
      }
      .pos-option--disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .pos-option input {
        accent-color: var(--color-primary);
      }
      .pos-option__name {
        flex: 1;
        min-width: 0;
      }
      .pos-option__price {
        font-weight: var(--fw-medium);
        color: var(--color-text-secondary);
        white-space: nowrap;
      }
      .pos-options__hint {
        margin: 0;
        font-size: var(--fs-sm);
        color: var(--color-warning, var(--color-text-secondary));
      }
      .pos-options__retry {
        align-self: flex-start;
        min-height: 44px;
        padding: 0.5rem 1rem;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-surface, var(--color-background));
        color: var(--color-text-primary);
        font-size: var(--fs-sm);
        font-weight: var(--fw-medium);
        cursor: pointer;
      }
      .pos-options__retry:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }
      .pos-options__total {
        margin: 0;
        font-size: var(--fs-sm);
        font-weight: var(--fw-medium);
        color: var(--color-text-primary);
      }
    `,
  ],
})
export class ProductOptionSelectorComponent {
  private readonly optionsService = inject(EcommerceProductOptionsService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly tableContext = inject(TableContextService);

  readonly productId = input.required<number>();
  /** Cantidad de la línea: reparte el precio de los grupos "por línea". */
  readonly quantity = input<number>(1);
  readonly stateChange = output<ProductOptionSelectorState>();

  readonly groups = signal<EcommerceProductOptionGroup[]>([]);
  readonly selectedIds = signal<number[]>([]);
  /** Hay una consulta de grupos en curso (también al reintentar). */
  readonly loading = signal(false);
  /** La última consulta de grupos falló por red o por el servidor. */
  private readonly loadError = signal(false);
  /**
   * La falla solo bloquea si el producto puede tener adiciones: las tiene, o
   * aún no se sabe. Al ser `computed` se corrige solo si la lista llega
   * después de la falla.
   */
  readonly loadFailed = computed(
    () => this.loadError() && this.optionsService.mayHaveOptions(this.productId()),
  );
  /** Mesa (QR) donde no se pide a la cuenta: el producto se ve sin adiciones. */
  private readonly skipsOptions = computed(
    () => this.tableContext.isActive() && !this.tableContext.isOpenTab(),
  );
  readonly loadFailedMessage = OPTION_GROUPS_LOAD_FAILED_MESSAGE;
  private loadSubscription?: Subscription;

  /** Mínimo efectivo: un grupo obligatorio exige al menos 1. */
  private requiredCount(g: EcommerceProductOptionGroup): number {
    return Math.max(g.min_select || 0, g.is_required ? 1 : 0);
  }

  private chosenIn(g: EcommerceProductOptionGroup): number[] {
    const selected = this.selectedIds();
    return g.options.filter((o) => selected.includes(o.id)).map((o) => o.id);
  }

  /** Sumas per_unit/per_line de lo elegido. */
  private readonly deltaParts = computed<OptionDeltaParts>(() => {
    const selected = this.selectedIds();
    return sumOptionDeltaParts(
      this.groups().flatMap((g) =>
        g.options
          .filter((o) => selected.includes(o.id))
          .map((o) => ({ scope: g.scope, price_delta: o.price_delta })),
      ),
    );
  });

  /** Delta por unidad: mismo reparto que el servidor (por línea ÷ cantidad, al centavo hacia arriba). */
  readonly totalDelta = computed(() =>
    optionUnitDelta(this.deltaParts(), this.quantity()),
  );

  readonly state = computed<ProductOptionSelectorState>(() => {
    if (this.loadFailed()) return LOAD_FAILED_STATE;
    if (
      this.loading() &&
      this.tableContext.isOpenTab() &&
      this.optionsService.mayHaveOptions(this.productId())
    ) {
      return LOADING_STATE;
    }
    const groups = this.groups();
    if (groups.length === 0) return EMPTY_OPTION_STATE;
    let hint: string | null = null;
    for (const g of groups) {
      const need = this.requiredCount(g);
      if (this.chosenIn(g).length < need) {
        hint = `Elige ${need} ${need === 1 ? 'opción' : 'opciones'} en ${g.name}`;
        break;
      }
    }
    const labels: string[] = [];
    const ids: number[] = [];
    for (const g of groups) {
      for (const o of g.options) {
        if (this.selectedIds().includes(o.id)) {
          ids.push(o.id);
          labels.push(`${g.name}: ${o.name}`);
        }
      }
    }
    return {
      hasGroups: true,
      valid: hint === null,
      hint,
      selection:
        ids.length > 0
          ? {
              option_ids: ids,
              labels,
              delta_unit: this.totalDelta(),
              delta_parts: this.deltaParts(),
            }
          : null,
    };
  });

  constructor() {
    // Carga los grupos al cambiar de producto, o cuando el QR termina de
    // resolver el modo de la mesa, y reinicia la selección.
    effect(() => {
      this.productId();
      this.skipsOptions();
      untracked(() => this.load());
    });
    // Notifica al padre cada cambio de estado.
    effect(() => {
      const s = this.state();
      untracked(() => this.stateChange.emit(s));
    });
  }

  /** Carga (o reintenta) los grupos del producto actual. */
  load(): void {
    this.loadSubscription?.unsubscribe();
    this.groups.set([]);
    this.selectedIds.set([]);
    if (this.skipsOptions()) {
      this.loadError.set(false);
      this.loading.set(false);
      return;
    }
    // El aviso de falla (y el bloqueo) sigue hasta que un reintento responda.
    this.loading.set(true);
    this.loadSubscription = this.optionsService
      .getForProduct(this.productId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (groups) => {
          this.groups.set(groups);
          this.loadError.set(false);
          this.loading.set(false);
        },
        error: () => {
          this.loadError.set(true);
          this.loading.set(false);
        },
      });
  }

  delta(value: string | number): number {
    return Number(value) || 0;
  }

  money(value: number): string {
    return this.currency.format(value);
  }

  ruleLabel(g: EcommerceProductOptionGroup): string {
    const need = this.requiredCount(g);
    if (need > 0 && need === g.max_select) {
      return need === 1 ? 'Obligatorio, elige 1' : `Obligatorio, elige ${need}`;
    }
    if (need > 0) return `Obligatorio, hasta ${g.max_select}`;
    return g.max_select === 1 ? 'Opcional' : `Opcional, máximo ${g.max_select}`;
  }

  /** Radio solo si es de elección única y obligatoria; si es opcional se puede desmarcar. */
  isRadio(g: EcommerceProductOptionGroup): boolean {
    return g.max_select === 1 && this.requiredCount(g) > 0;
  }

  isSelected(optionId: number): boolean {
    return this.selectedIds().includes(optionId);
  }

  /** No deja marcar más opciones del máximo del grupo. */
  isBlocked(g: EcommerceProductOptionGroup, optionId: number): boolean {
    if (g.max_select === 1 || this.isSelected(optionId)) return false;
    return this.chosenIn(g).length >= g.max_select;
  }

  toggle(g: EcommerceProductOptionGroup, optionId: number): void {
    const current = this.selectedIds();
    if (current.includes(optionId)) {
      // Un radio obligatorio no se desmarca (se cambia eligiendo otra).
      if (this.isRadio(g)) return;
      this.selectedIds.set(current.filter((id) => id !== optionId));
      return;
    }
    if (g.max_select === 1) {
      const groupIds = g.options.map((o) => o.id);
      this.selectedIds.set([
        ...current.filter((id) => !groupIds.includes(id)),
        optionId,
      ]);
      return;
    }
    if (this.chosenIn(g).length >= g.max_select) return;
    this.selectedIds.set([...current, optionId]);
  }
}
