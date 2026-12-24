import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';
import {
  IconComponent,
  InputsearchComponent,
  QuantityControlComponent,
} from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { normalizeText, searchTokens } from '../../../../../../shared/utils/highlight-parts';
import { sumOptionDeltaParts } from '../../../../../../shared/utils/option-pricing.util';
import {
  PosOptionNote,
  PosOptionSelection,
  PosProductOption,
  PosProductOptionGroup,
} from '../../services/pos-product-options.service';
import { AppImageDirective } from '../../../../../../shared/directives/app-image.directive';

/** Con más adiciones que estas (sumando todos los grupos) aparece el buscador. */
const SEARCH_THRESHOLD = 5;

/** Grupo en pantalla: el original (reglas min/max) y sus opciones visibles. */
interface VisibleOptionGroup {
  group: PosProductOptionGroup;
  options: PosProductOption[];
}

/**
 * Add-on (adiciones) selector shown after the product / variant is chosen.
 * Rules per group: min/max/required. The server revalidates and recalculates
 * the price; the preview here is informational (quantity 1).
 */
@Component({
  selector: 'app-pos-option-selector',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AppImageDirective, IconComponent, InputsearchComponent, QuantityControlComponent, CurrencyPipe],
  template: `
    <div
      class="fixed inset-0 z-[10000] flex items-center justify-center p-4"
      (click)="onBackdropClick($event)"
    >
      <div class="absolute inset-0 bg-black/50 backdrop-blur-sm"></div>

      <div
        class="relative bg-surface rounded-2xl shadow-2xl border border-border w-full max-w-md max-h-[85vh] flex flex-col overflow-hidden z-10"
        [class.h-full]="showSearch()"
        role="dialog"
        aria-modal="true"
        aria-label="Elegir adiciones"
        (click)="$event.stopPropagation()"
      >
        <div class="px-5 py-4 border-b border-border flex items-center justify-between">
          <div>
            <h3 class="text-lg font-semibold text-text-primary">Adiciones</h3>
            <p class="text-sm text-text-secondary mt-0.5">{{ productName() }}</p>
          </div>
          <button
            type="button"
            (click)="onClose()"
            aria-label="Cerrar adiciones"
            class="w-8 h-8 rounded-full border border-border bg-surface hover:bg-muted flex items-center justify-center transition-colors"
          >
            <app-icon name="x" [size]="16" class="text-text-primary"></app-icon>
          </button>
        </div>

        @if (showSearch()) {
          <div class="shrink-0 px-4 pt-4">
            <app-inputsearch
              #search
              placeholder="Buscar adición…"
              ariaLabel="Buscar adición"
              [debounceTime]="0"
              [autofocus]="focusSearchOnOpen"
              (searchChange)="searchQuery.set($event)"
              (clear)="search.focusInput()"
              (keydown.enter)="onSearchEnter($event)"
            />
            <!-- Siempre presente: un lector de pantalla no anuncia de forma
                 fiable una región viva que aparece junto con su texto. -->
            <p
              class="text-center text-sm text-text-secondary"
              [class.py-6]="noResults()"
              role="status"
            >{{ noResults() ? 'Sin resultados' : '' }}</p>
          </div>
        }

        <div class="flex-1 overflow-y-auto p-4 flex flex-col gap-5">
          @for (view of visibleGroups(); track view.group.id) {
            @let group = view.group;
            <section>
              <div class="flex items-baseline justify-between gap-2 mb-2">
                <h4 class="text-sm font-bold text-text-primary">{{ group.name }}</h4>
                <span class="text-xs text-text-secondary">{{ ruleLabel(group) }}</span>
              </div>
              <div class="flex flex-col gap-2">
                @for (option of view.options; track option.id) {
                  <div
                    class="rounded-xl border transition-all"
                    [class]="
                      isSelected(option.id)
                        ? 'border-primary bg-primary/5'
                        : 'border-border hover:border-primary'
                    "
                  >
                  <button
                    type="button"
                    class="w-full flex items-center gap-3 p-3 text-left"
                    [class.opacity-50]="isDisabled(group, option)"
                    [disabled]="isDisabled(group, option)"
                    [attr.aria-pressed]="isSelected(option.id)"
                    (click)="toggle(group, option)"
                  >
                    <span
                      class="w-5 h-5 shrink-0 border flex items-center justify-center"
                      [class]="
                        (isSingle(group) ? 'rounded-full' : 'rounded-md') +
                        (isSelected(option.id)
                          ? ' bg-primary border-primary text-white'
                          : ' border-border')
                      "
                    >
                      @if (isSelected(option.id)) {
                        <app-icon name="check" [size]="12"></app-icon>
                      }
                    </span>
                    <!-- Recuadro neutro como la grilla de productos del POS:
                         bg-muted es el mismo color que text-text-secondary
                         y dejaba el ícono de respaldo invisible (QUI-994). -->
                    <span
                      data-testid="option-thumb"
                      class="w-10 h-10 shrink-0 rounded-lg overflow-hidden bg-surface-secondary border border-border flex items-center justify-center"
                    >
                      @if (imageOf(option); as src) {
                        <img
                          [appImage]="src"
                          display="112px"
                          [alt]="option.name"
                          class="w-full h-full object-cover"
                          loading="lazy"
                        />
                      } @else {
                        <app-icon
                          name="image"
                          [size]="16"
                          class="text-text-secondary"
                        ></app-icon>
                      }
                    </span>
                    <span class="flex-1 text-sm font-medium text-text-primary">
                      {{ option.name }}
                    </span>
                    @if (delta(option) > 0) {
                      <span class="text-sm font-semibold text-text-secondary">
                        +{{ delta(option) | currency }}
                      </span>
                    }
                  </button>
                  @if (isSelected(option.id)) {
                    <div class="px-3 pb-3">
                      <input
                        type="text"
                        maxlength="500"
                        class="w-full h-9 rounded-lg border border-border bg-surface px-3 text-sm text-text-primary placeholder:text-text-secondary focus:outline-none focus:border-primary"
                        placeholder="Nota para {{ option.name }} (opcional)"
                        [attr.aria-label]="'Nota para ' + option.name"
                        [value]="noteOf(option.id)"
                        (input)="setNote(option.id, $any($event.target).value)"
                      />
                    </div>
                  }
                  </div>
                }
              </div>
            </section>
          }
        </div>

        <div class="px-5 py-4 border-t border-border flex flex-col gap-2">
          @if (firstMissing(); as missing) {
            <p class="text-xs text-warning" role="status">{{ missing }}</p>
          }
          @if (showQuantity()) {
            <div class="flex items-center justify-between text-sm" data-testid="option-quantity">
              <span class="text-text-secondary">Cantidad</span>
              <app-quantity-control
                size="sm"
                [min]="1"
                [value]="quantity()"
                [editable]="true"
                (valueChange)="quantity.set($event)"
              ></app-quantity-control>
            </div>
          }
          <div class="flex items-center justify-between text-sm">
            <span class="text-text-secondary">Precio base + adiciones</span>
            <span class="font-bold text-text-primary">
              {{ basePrice() + totalDelta() | currency }}
            </span>
          </div>
          <div class="flex gap-2">
            <button
              type="button"
              class="flex-1 h-10 sm:h-11 rounded-xl border border-border text-sm font-semibold text-text-primary"
              (click)="onClose()"
            >
              Cancelar
            </button>
            <button
              type="button"
              class="flex-1 h-10 sm:h-11 rounded-xl bg-primary text-white text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed"
              [disabled]="!!firstMissing()"
              (click)="onConfirm()"
            >
              {{ confirmLabel() }}
            </button>
          </div>
        </div>
      </div>
    </div>
  `,
})
export class PosOptionSelectorComponent {
  readonly productName = input.required<string>();
  readonly groups = input.required<PosProductOptionGroup[]>();
  /** Unit price of the product/variant, for the preview only. */
  readonly basePrice = input<number>(0);
  /**
   * Muestra un control de cantidad y la emite en `quantity` (cuenta de la mesa).
   * Apagado por defecto: el POS sigue agregando una unidad por confirmación.
   */
  readonly showQuantity = input(false);
  /** Cantidad con la que abre el control (solo con `showQuantity`). */
  readonly initialQuantity = input(1);

  /**
   * Adiciones y notas con las que abre, para editar una línea ya armada (orden
   * del chat). Vacías por defecto: el POS y las mesas siempre abren en blanco.
   */
  readonly initialOptionIds = input<readonly number[]>([]);
  readonly initialNotes = input<readonly PosOptionNote[]>([]);

  readonly quantity = linkedSignal(() => Math.max(1, this.initialQuantity()));

  readonly confirmed = output<PosOptionSelection>();
  readonly closed = output<void>();

  private readonly selectedIds = linkedSignal<ReadonlySet<number>>(
    () => new Set(this.initialOptionIds()),
  );
  private readonly notes = linkedSignal<Readonly<Record<number, string>>>(() =>
    Object.fromEntries(this.initialNotes().map(({ option_id, note }) => [option_id, note])),
  );

  readonly searchQuery = signal('');

  /**
   * Con puntero fino el buscador toma el foco al abrir; en pantalla táctil no,
   * para no desplegar el teclado virtual.
   */
  readonly focusSearchOnOpen =
    typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: fine)').matches;

  readonly showSearch = computed(
    () =>
      this.groups().reduce((total, group) => total + group.options.length, 0) >
      SEARCH_THRESHOLD,
  );

  /**
   * Solo cambia lo que se ve: la selección, el precio y las reglas del grupo
   * se calculan siempre sobre `groups()` completo.
   */
  readonly visibleGroups = computed<VisibleOptionGroup[]>(() => {
    const tokens = this.showSearch() ? searchTokens(this.searchQuery()) : [];
    const views = this.groups().map((group) => ({ group, options: group.options }));
    if (!tokens.length) return views;
    return views
      .map(({ group, options }) => ({
        group,
        options: options.filter((option) => {
          const name = normalizeText(option.name);
          return tokens.every((token) => name.includes(token));
        }),
      }))
      .filter((view) => view.options.length > 0);
  });

  readonly noResults = computed(
    () => this.showSearch() && this.visibleGroups().length === 0,
  );

  /**
   * Enter en el campo no debe llegar al atajo del POS que abre el cobro. Solo en
   * el campo: cancelarlo sobre la «X» anularía su clic nativo.
   */
  onSearchEnter(event: Event): void {
    if (event.target instanceof HTMLInputElement) event.preventDefault();
  }

  imageOf(option: PosProductOption): string | null {
    return option.component_product?.image_url || null;
  }

  noteOf(optionId: number): string {
    return this.notes()[optionId] ?? '';
  }

  setNote(optionId: number, value: string): void {
    this.notes.update((current) => ({ ...current, [optionId]: value }));
  }

  readonly totalDelta = computed(() => {
    const ids = this.selectedIds();
    let total = 0;
    for (const group of this.groups()) {
      for (const option of group.options) {
        if (ids.has(option.id)) total += this.delta(option);
      }
    }
    return total;
  });

  /** First unmet rule ("Elige 1 opción en Cubierta"), or null when valid. */
  /** HOTFIX 18-dic: deja claro que se puede agregar sin adiciones. */
  readonly confirmLabel = computed<string>(() =>
    this.selectedIds().size > 0 ? 'Agregar' : 'Agregar sin adiciones',
  );

  readonly firstMissing = computed<string | null>(() => {
    const ids = this.selectedIds();
    for (const group of this.groups()) {
      const needed = this.minRequired(group);
      const chosen = group.options.filter((o) => ids.has(o.id)).length;
      if (chosen < needed) {
        return `Elige ${needed} ${needed === 1 ? 'opción' : 'opciones'} en ${group.name}`;
      }
    }
    return null;
  });

  delta(option: PosProductOption): number {
    const value = Number(option.price_delta ?? 0);
    return Number.isFinite(value) ? value : 0;
  }

  isSelected(optionId: number): boolean {
    return this.selectedIds().has(optionId);
  }

  isSingle(group: PosProductOptionGroup): boolean {
    return this.maxAllowed(group) === 1;
  }

  isDisabled(group: PosProductOptionGroup, option: PosProductOption): boolean {
    if (this.isSelected(option.id) || this.isSingle(group)) return false;
    return this.countIn(group) >= this.maxAllowed(group);
  }

  ruleLabel(group: PosProductOptionGroup): string {
    const min = this.minRequired(group);
    const max = this.maxAllowed(group);
    const unitHint = group.scope === 'per_line' ? ' · una vez por línea' : '';
    const hint = unitHint + this.fullHint(group);
    if (min > 0 && min === max) return `Obligatorio: ${min}${hint}`;
    if (min > 0) return `Obligatorio: ${min} a ${max}${hint}`;
    return `Opcional: hasta ${max}${hint}`;
  }

  toggle(group: PosProductOptionGroup, option: PosProductOption): void {
    const next = new Set(this.selectedIds());
    if (next.has(option.id)) {
      next.delete(option.id);
    } else if (this.isSingle(group)) {
      group.options.forEach((o) => next.delete(o.id));
      next.add(option.id);
    } else if (this.countIn(group) < this.maxAllowed(group)) {
      next.add(option.id);
    }
    this.selectedIds.set(next);
  }

  onConfirm(): void {
    if (this.firstMissing()) return;
    const ids = this.selectedIds();
    const chosen = this.groups().flatMap((g) =>
      g.options.filter((o) => ids.has(o.id)),
    );
    const delta_parts = sumOptionDeltaParts(
      this.groups().flatMap((g) =>
        g.options
          .filter((o) => ids.has(o.id))
          .map((o) => ({ scope: g.scope, price_delta: this.delta(o) })),
      ),
    );
    const option_notes: PosOptionNote[] = chosen
      .map((o) => ({ option_id: o.id, note: (this.notes()[o.id] ?? '').trim() }))
      .filter((n) => n.note.length > 0);
    this.confirmed.emit({
      option_ids: chosen.map((o) => o.id),
      ...(option_notes.length ? { option_notes } : {}),
      labels: chosen.map((o) => o.name),
      delta: this.totalDelta(),
      delta_parts,
      ...(this.showQuantity() ? { quantity: Math.max(1, this.quantity()) } : {}),
    });
  }

  onClose(): void {
    this.closed.emit();
  }

  onBackdropClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) this.onClose();
  }

  /** Explica por qué las demás salen deshabilitadas, aunque el filtro oculte las elegidas. */
  private fullHint(group: PosProductOptionGroup): string {
    const max = group.max_select;
    if (max <= 1 || this.countIn(group) < max) return '';
    return ` · ${max} de ${max} elegidas`;
  }

  private minRequired(group: PosProductOptionGroup): number {
    return Math.max(group.min_select ?? 0, group.is_required ? 1 : 0);
  }

  /** `max_select` <= 0 means no limit. */
  private maxAllowed(group: PosProductOptionGroup): number {
    return group.max_select > 0 ? group.max_select : group.options.length;
  }

  private countIn(group: PosProductOptionGroup): number {
    const ids = this.selectedIds();
    return group.options.filter((o) => ids.has(o.id)).length;
  }
}
