import {
  Component,
  forwardRef,
  HostListener,
  ElementRef,
  inject,
  signal,
  computed,
  effect,
  input,
  output,
  viewChild,
} from '@angular/core';

import {
  ControlValueAccessor,
  NG_VALUE_ACCESSOR,
  FormsModule,
  ReactiveFormsModule,
} from '@angular/forms';
import { IconComponent } from '../icon/icon.component';
import { TooltipComponent } from '../tooltip/tooltip.component';
import { FormStyleVariant } from '../../types/form.types';
import { normalizeText } from '../../utils/highlight-parts';
import { nextActiveIndex, opensUpward, revealActiveOption } from '../../utils/list-navigation.util';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import { OPTIONS_BATCH } from '../selector/selector.component';

export interface MultiSelectorOption {
  value: string | number;
  label: string;
  disabled?: boolean;
  description?: string;
  /** Texto bajo el nombre, también buscable (por ejemplo, el pipeline de una etapa). */
  detail?: string;
  /** Texto del chip cuando el nombre solo no basta; por defecto, `label`. */
  chipLabel?: string;
  icon?: string;
}

/** Alto aproximado del panel (`max-h-60` más el buscador). */
const PANEL_HEIGHT = 260;
let nextListId = 0;

export type MultiSelectorSize = 'sm' | 'md' | 'lg';

@Component({
  selector: 'app-multi-selector',
  standalone: true,
  imports: [FormsModule, ReactiveFormsModule, IconComponent, TooltipComponent],
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => MultiSelectorComponent),
      multi: true,
    },
  ],
  template: `
    <div class="w-full">
      @if (label()) {
        <label
          [class]="labelClasses"
          class="label-with-tooltip"
          [class.opacity-50]="disabled()"
          >
          <span>{{ label() }}</span>
          @if (tooltipText()) {
            <app-tooltip [content]="tooltipText()" position="top">
              <span class="help-icon">
                <app-icon name="help-circle" [size]="14"></app-icon>
              </span>
            </app-tooltip>
          }
          @if (required()) {
            <span class="text-[var(--color-destructive)] ml-0.5">*</span>
          }
        </label>
      }
    
      <div class="relative">
        <!-- Trigger Button -->
        <button
          #triggerButton
          type="button"
          [disabled]="disabled()"
          [attr.aria-label]="triggerAriaLabel()"
          [attr.aria-expanded]="isOpen()"
          aria-haspopup="listbox"
          (click)="toggleDropdown()"
          [class]="triggerClasses"
          [class.border-border]="!errorText()"
          [class.border-destructive]="errorText()"
          >
          <div class="flex min-w-0 flex-wrap gap-1.5 items-center pr-6">
            <!-- Selected chips -->
            @for (value of selectedValues(); track value) {
              <span
              class="inline-flex min-w-0 max-w-full items-center gap-1 px-2 py-0.5 text-xs font-medium
                     bg-primary-50 text-primary-600 border border-primary-200"
                style="border-radius: var(--radius-sm);"
                >
                <span class="truncate">{{ getOptionLabel(value) }}</span>
                <button
                  type="button"
                  [attr.aria-label]="'Quitar ' + getOptionLabel(value)"
                  (click)="removeValue(value, $event)"
                  class="hover:text-primary-800 transition-colors"
                  >
                  <app-icon name="x" [size]="12"></app-icon>
                </button>
              </span>
            }
    
            <!-- Placeholder -->
            @if (selectedValues().length === 0) {
              <span
                class="text-[var(--color-text-secondary)]"
                >
                {{ placeholder() }}
              </span>
            }
          </div>
    
          <!-- Chevron -->
          <div class="absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none text-[var(--color-text-secondary)]">
            <app-icon [name]="isOpen() ? 'chevron-up' : 'chevron-down'" [size]="16"></app-icon>
          </div>
        </button>
    
        <!-- Dropdown -->
        @if (isOpen()) {
          <div
            class="absolute z-[10000] w-full bg-[var(--color-surface)] border border-border shadow-lg max-h-60 overflow-auto"
            [class.mt-1]="!dropUp()"
            [class.mb-1]="dropUp()"
            [class.top-full]="!dropUp()"
            [class.bottom-full]="dropUp()"
            (scroll)="onListScroll($event)"
            style="border-radius: var(--radius-sm);"
            >
            <!-- Search input -->
            <div class="p-2 border-b border-border sticky top-0 bg-[var(--color-surface)]">
              <input
                #searchInput
                type="text"
                role="combobox"
                autocomplete="off"
                aria-expanded="true"
                aria-autocomplete="list"
                [attr.aria-label]="searchPlaceholder()"
                [attr.aria-controls]="listId"
                [attr.aria-activedescendant]="activeIndex() >= 0 ? listId + '-' + activeIndex() : null"
                [ngModel]="searchTerm()"
                (ngModelChange)="onSearch($event)"
                (keydown)="onSearchKeydown($event)"
              class="w-full px-3 py-1.5 text-sm border border-border
                     hover:border-[var(--color-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)] focus:border-[var(--color-primary)]
                     bg-[var(--color-surface)] text-[var(--color-text-primary)]"
                style="border-radius: var(--radius-sm);"
                [placeholder]="searchPlaceholder()"
                />
              @if (limitReached()) {
                <p class="mt-1 text-xs text-[var(--color-text-secondary)]" role="status">
                  Ya elegiste el máximo de {{ maxSelected() }}.
                </p>
              }
            </div>
            <!-- Options -->
            <div class="py-1" role="listbox" aria-multiselectable="true" [id]="listId">
              @for (option of renderedOptions(); track option.value; let i = $index) {
                <button
                  type="button"
                  role="option"
                  [id]="listId + '-' + i"
                  [attr.aria-selected]="isSelected(option.value)"
                  [attr.data-active]="i === activeIndex()"
                  [disabled]="isBlocked(option)"
                  (click)="toggleOption(option)"
              class="w-full min-h-11 scroll-mt-14 px-3 py-2 text-left text-sm flex items-center gap-2 transition-colors md:min-h-0
                     hover:bg-[var(--color-surface-hover)] disabled:opacity-50 disabled:cursor-not-allowed"
                  [class.bg-primary-50]="isSelected(option.value)"
                  [class.font-semibold]="isSelected(option.value)"
                  [class.ring-2]="i === activeIndex()"
                  [class.ring-inset]="i === activeIndex()"
                  [class.ring-primary]="i === activeIndex()"
                  >
                  <!-- Checkbox indicator -->
                  <div
                    class="w-4 h-4 shrink-0 border flex items-center justify-center transition-colors shadow-sm"
                    [class.border-primary-600]="isSelected(option.value)"
                    [class.bg-primary-600]="isSelected(option.value)"
                    [class.border-gray-300]="!isSelected(option.value)"
                    style="border-radius: var(--radius-sm);"
                    >
                    @if (isSelected(option.value)) {
                      <app-icon
                        name="check"
                        [size]="12"
                        class="text-white"
                      ></app-icon>
                    }
                  </div>
                  @if (option.detail) {
                    <span class="flex-1 min-w-0">
                      <span class="block break-words text-[var(--color-text-primary)]">{{ option.label }}</span>
                      <span
                        class="block break-words text-xs font-normal text-[var(--color-text-secondary)]"
                        data-testid="multi-selector-option-detail"
                        >{{ option.detail }}</span>
                    </span>
                  } @else {
                    <span class="flex-1 min-w-0 text-[var(--color-text-primary)] truncate" [class.text-primary-700]="isSelected(option.value)">{{ option.label }}</span>
                  }
                  @if (option.description) {
                    <span
                      class="text-xs text-[var(--color-text-secondary)] truncate whitespace-nowrap overflow-hidden max-w-[40%] shrink-0"
                      [title]="option.description"
                    >
                      {{ option.description }}
                    </span>
                  }
                </button>
              }
              @if (filteredOptions().length === 0) {
                <div
                  class="px-3 py-4 text-center text-sm text-[var(--color-text-secondary)]"
                  >
                  No se encontraron opciones
                </div>
              }
            </div>
          </div>
        }
      </div>
    
      <!-- Help/Error text -->
      @if (helpText() || errorText()) {
        <div class="mt-1 text-sm">
          @if (helpText() && !errorText()) {
            <span class="text-[var(--color-text-secondary)]">
              {{ helpText() }}
            </span>
          }
          @if (errorText()) {
            <span class="text-[var(--color-destructive)] flex items-center gap-1 font-medium">
              <app-icon name="alert-circle" [size]="12"></app-icon>
              {{ errorText() }}
            </span>
          }
        </div>
      }
    </div>
    `,
  styles: [`
    :host {
      display: block;
    }

    .label-with-tooltip {
      display: flex;
      align-items: center;
      gap: 0.25rem;
    }

    .help-icon {
      color: var(--color-text-muted);
      cursor: help;
      position: relative;
      display: inline-flex;
      transition: color 0.2s ease;
    }

    .help-icon:hover {
      color: var(--vx-primary-text, var(--color-primary));
    }
  `],
})
export class MultiSelectorComponent implements ControlValueAccessor {
  private elementRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly uiScale = inject(UiScaleService);
  private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('searchInput');
  private readonly triggerButton = viewChild<ElementRef<HTMLButtonElement>>('triggerButton');
  protected readonly listId = `multi-selector-list-${(nextListId += 1)}`;

  readonly label = input<string>('');
  readonly placeholder = input<string>('Seleccionar...');
  readonly helpText = input<string>('');
  readonly tooltipText = input<string>('');
  readonly errorText = input<string>('');
  readonly required = input<boolean>(false);
  readonly disabled = input<boolean>(false);
  readonly size = input<MultiSelectorSize>('md');
  readonly styleVariant = input<FormStyleVariant>('modern');
  readonly options = input<MultiSelectorOption[]>([]);

  /** Nombre accesible cuando no hay `label` visible. */
  readonly ariaLabel = input<string>('');
  readonly searchPlaceholder = input<string>('Buscar...');
  /** Tope de opciones elegidas; 0 = sin tope. */
  readonly maxSelected = input<number>(0);

  readonly valueChange = output<(string | number)[]>();
  /** Texto buscado ('' al abrir), para quien completa `options` desde el servidor. */
  readonly searchChange = output<string>();

  readonly selectedValues = signal<(string | number)[]>([]);
  readonly isOpen = signal<boolean>(false);
  readonly searchTerm = signal<string>('');
  /** Abre hacia arriba cuando abajo no cabe (como `app-selector`). */
  readonly dropUp = signal(false);
  /** Opción resaltada con el teclado; -1 = ninguna. */
  readonly activeIndex = signal(-1);

  protected readonly limitReached = computed(
    () => this.maxSelected() > 0 && this.selectedValues().length >= this.maxSelected(),
  );
  protected readonly triggerAriaLabel = computed(() => {
    if (!this.ariaLabel()) return null;
    const chosen = this.selectedValues().map((value) => this.getOptionLabel(value)).join(', ');
    return `${this.ariaLabel()}: ${chosen || this.placeholder()}`;
  });

  constructor() {
    // Al abrir, el foco va al buscador para escribir de una vez.
    effect(() => {
      if (this.isOpen()) this.searchInput()?.nativeElement.focus();
    });
  }

  readonly filteredOptions = computed(() => {
    const term = normalizeText(this.searchTerm());
    if (!term) return this.options();
    return this.options().filter((o) =>
      [o.label, o.description, o.detail].some((text) => normalizeText(text).includes(term)),
    );
  });

  /** Opciones pintadas: las listas largas crecen al desplazarse. */
  private readonly renderLimit = signal(OPTIONS_BATCH);
  readonly renderedOptions = computed(() =>
    this.filteredOptions().slice(0, this.renderLimit()),
  );

  onListScroll(event: Event): void {
    if (this.renderLimit() >= this.filteredOptions().length) return;
    const list = event.target as HTMLElement;
    if (list.scrollTop + list.clientHeight >= list.scrollHeight - 200) {
      this.renderLimit.update((limit) => limit + OPTIONS_BATCH);
    }
  }

  private onChange: (value: (string | number)[]) => void = () => { };
  private onTouched: () => void = () => { };

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    const target = event.target as Node | null;
    if (!target) return;
    const path = event.composedPath();
    const isInside = path.some((node) => node === this.elementRef.nativeElement);
    if (!isInside) {
      this.isOpen.set(false);
    }
  }

  // ControlValueAccessor
  writeValue(value: (string | number)[] | null): void {
    this.selectedValues.set(value || []);
  }

  registerOnChange(fn: (value: (string | number)[]) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(_isDisabled: boolean): void {
    // disabled is managed via input() signal — no action needed
  }

  // UI Methods
  toggleDropdown(): void {
    if (this.disabled()) return;
    if (!this.isOpen()) {
      this.searchTerm.set('');
      this.renderLimit.set(OPTIONS_BATCH);
      this.activeIndex.set(-1);
      this.dropUp.set(
        opensUpward(this.elementRef.nativeElement, PANEL_HEIGHT * this.uiScale.factor()),
      );
      this.searchChange.emit('');
    }
    this.isOpen.update(v => !v);
  }

  /** Flechas para moverse, Enter para marcar o quitar; el panel sigue abierto. */
  onSearchKeydown(event: KeyboardEvent): void {
    const options = this.filteredOptions();
    if (event.key === 'Enter') {
      event.preventDefault();
      const active = options[this.activeIndex()];
      if (active) this.toggleOption(active);
      return;
    }
    const next = nextActiveIndex(event.key, this.activeIndex(), options);
    if (next === null) return;
    event.preventDefault();
    this.activeIndex.set(next);
    if (next >= this.renderLimit()) this.renderLimit.update((limit) => limit + OPTIONS_BATCH);
    revealActiveOption(this.elementRef.nativeElement);
  }

  /** Esc cierra solo el panel, no el modal que lo contiene (como `app-selector`). */
  @HostListener('keydown.escape', ['$event'])
  onEscape(event: Event): void {
    if (!this.isOpen()) return;
    event.preventDefault();
    event.stopPropagation();
    this.isOpen.set(false);
    this.triggerButton()?.nativeElement.focus();
  }

  /** Sin tope libre solo se pueden quitar las ya elegidas. */
  protected isBlocked(option: MultiSelectorOption): boolean {
    return !!option.disabled || (this.limitReached() && !this.isSelected(option.value));
  }

  toggleOption(option: MultiSelectorOption): void {
    if (this.isBlocked(option)) return;

    const current = this.selectedValues();
    const index = current.findIndex(v => v == option.value);
    if (index === -1) {
      this.selectedValues.set([...current, option.value]);
    } else {
      this.selectedValues.set(current.filter(v => v != option.value));
    }

    this.emitChange();
  }

  removeValue(value: string | number, event: MouseEvent): void {
    event.stopPropagation();
    this.selectedValues.update(current => current.filter(v => v != value));
    this.emitChange();
  }

  isSelected(value: string | number): boolean {
    return this.selectedValues().some(v => v == value);
  }

  getOptionLabel(value: string | number): string {
    // Igualdad laxa como `isSelected`: el dropdown de filtros guarda textos y
    // las opciones pueden traer ids numéricos; con `===` el chip mostraba el id.
    const option = this.options().find(o => o.value == value);
    // Fallback deliberadamente neutro. NO prefijar con "ID: " — este
    // componente lo consumen 18 archivos, y sus opciones casi siempre se
    // cargan de forma asíncrona: durante esa ventana `options()` está vacío
    // y TODOS los chips caerían al fallback, así que el prefijo convertiría
    // un valor transitorio en texto visible para el usuario en cupones,
    // productos, remisiones y promociones. La causa raíz (el preseleccionado
    // fuera del límite de paginación) se resuelve trayendo esos ítems en el
    // consumidor — ver `loadProductOptions()` en promotion-form-modal.
    return option?.chipLabel || option?.label || String(value);
  }

  onSearch(term: string): void {
    this.searchTerm.set(term);
    this.renderLimit.set(OPTIONS_BATCH);
    this.activeIndex.set(term.trim() ? 0 : -1);
    this.searchChange.emit(term);
  }

  private emitChange(): void {
    const current = this.selectedValues();
    this.onChange(current);
    this.onTouched();
    this.valueChange.emit(current);
  }

  // CSS class getters
  get labelClasses(): string {
    const baseClasses = ['block', 'font-medium', 'mb-2'];

    if (this.styleVariant() === 'modern') {
      return [
        ...baseClasses,
        'text-[11px]',
        'uppercase',
        'tracking-[0.05em]',
        'text-[var(--color-text-muted)]',
      ].join(' ');
    }

    return [
      ...baseClasses,
      'text-sm',
      'text-[var(--color-text-primary)]',
    ].join(' ');
  }

  get triggerClasses(): string {
    const baseClasses = [
      'vx-field',
      'w-full',
      'px-3',
      'py-2',
      'text-left',
      'border',
      'bg-[var(--color-surface)]',
      'transition-colors',
      'hover:border-[var(--color-primary)]',
      'focus:border-[var(--color-primary)]',
      'focus:outline-none',
      'disabled:opacity-50',
      'disabled:cursor-not-allowed',
    ];

    // Unified height system (matches Button, Input, Selector)
    // sm: 32px mobile → 36px desktop
    // md: 40px mobile → 44px desktop
    // lg: 48px mobile → 52px desktop
    const sizeClasses = {
      sm: ['min-h-8', 'sm:min-h-9'],
      md: ['min-h-10', 'sm:min-h-11'],
      lg: ['min-h-12', 'sm:min-h-[52px]'],
    };

    if (this.styleVariant() === 'modern') {
      return [
        ...baseClasses,
        ...sizeClasses[this.size()],
        'rounded-xl',
        '!bg-[var(--color-background)]',
        'focus:!bg-[var(--color-surface)]',
        'focus:shadow-[0_0_0_2px_var(--color-ring)]',
      ].join(' ');
    }

    // Classic: with ring focus
    return [
      ...baseClasses,
      ...sizeClasses[this.size()],
      'rounded-xl',
      'focus:ring-2',
      'focus:ring-[var(--color-ring)]',
      'focus:border-[var(--color-primary)]',
    ].join(' ');
  }
}
