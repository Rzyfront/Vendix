import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  HostListener,
  inject,
  input,
  model,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, debounceTime, distinctUntilChanged, map, of, switchMap, tap } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { StoreOrdersService } from '../../../orders/services/store-orders.service';
import type { Order } from '../../../orders/interfaces/order.interface';
import { formatTemplateDate, injectTemplateTimezone } from './templates-ui';

const SEARCH_DEBOUNCE_MS = 300;
const RESULTS_LIMIT = 10;

/** Order picked as the sample of a preview: its id and the line shown after choosing it. */
export interface TemplateSampleOrder {
  id: number;
  label: string;
}

interface OrderResult extends TemplateSampleOrder {
  detail: string;
}

/**
 * QUI-1199 (r1 H8, D93) · Search of the store's orders for «Datos reales»:
 * the order brings its products and its customer to the preview. It reads the
 * same `GET store/orders?search=` the orders list uses (always scoped to the
 * store), so there is no endpoint of its own. Optional: `null` = no order.
 */
@Component({
  selector: 'app-template-order-select',
  standalone: true,
  imports: [FormsModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-1">
      <label class="block text-sm font-medium text-text-primary" [attr.for]="inputId">{{ label() }}</label>
      <div class="relative">
        @if (selected(); as order) {
          <div class="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface p-2" data-testid="template-order-selected">
            <div class="flex min-w-0 items-center gap-2">
              <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <app-icon name="shopping-cart" [size]="14" />
              </span>
              <p class="truncate text-sm font-medium text-text-primary">{{ order.label }}</p>
            </div>
            <button
              type="button"
              class="shrink-0 rounded-md p-1 text-text-secondary hover:text-error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              aria-label="Quitar la orden"
              data-testid="template-order-clear"
              (click)="clear()"
            >
              <app-icon name="x" [size]="14" />
            </button>
          </div>
        } @else {
          <div class="relative">
            <input
              type="text"
              class="w-full rounded-xl border border-border bg-surface px-3 py-2 pr-8 text-sm text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
              [id]="inputId"
              [placeholder]="placeholder()"
              autocomplete="off"
              role="combobox"
              aria-autocomplete="list"
              [attr.aria-expanded]="isOpen()"
              [attr.aria-controls]="listId"
              [attr.aria-activedescendant]="activeOptionId()"
              data-testid="template-order-search"
              [ngModel]="query()"
              (ngModelChange)="onQueryChange($event)"
              (focus)="openDropdown()"
              (keydown)="onKeydown($event)"
            />
            <app-icon
              name="search"
              [size]="14"
              class="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-text-secondary"
            />
          </div>
        }

        @if (isOpen() && !selected()) {
          <div
            class="absolute left-0 right-0 top-full z-[10000] mt-1 max-h-64 overflow-y-auto rounded-xl border border-border bg-surface shadow-md"
            data-testid="template-order-results"
            role="listbox"
            [id]="listId"
            aria-label="Órdenes"
          >
            @if (loading()) {
              <div class="flex items-center justify-center gap-2 p-4 text-sm text-text-secondary" role="status">
                <app-icon name="loader-2" [size]="16" [spin]="true" />
                Buscando...
              </div>
            } @else if (failed()) {
              <p class="p-4 text-center text-sm text-text-secondary" role="alert">No pudimos buscar las órdenes. Inténtalo de nuevo.</p>
            } @else if (results().length === 0) {
              <p class="p-4 text-center text-sm text-text-secondary">
                {{ query().trim() ? 'No se encontraron órdenes' : 'Escribe el número de la orden o el nombre del cliente' }}
              </p>
            } @else {
              @for (order of results(); track order.id; let index = $index) {
                <div
                  role="option"
                  class="flex w-full cursor-pointer flex-col px-3 py-2 text-left transition-colors hover:bg-surface-secondary"
                  [class.bg-surface-secondary]="index === activeIndex()"
                  [id]="listId + '-' + order.id"
                  [attr.aria-selected]="index === activeIndex()"
                  [attr.data-testid]="'template-order-option-' + order.id"
                  (mousedown)="$event.preventDefault()"
                  (click)="select(order)"
                >
                  <span class="truncate text-sm font-medium text-text-primary">{{ order.label }}</span>
                  <span class="truncate text-xs text-text-secondary">{{ order.detail }}</span>
                </div>
              }
            }
          </div>
        }
      </div>
      @if (helpText()) {
        <p class="text-xs text-text-secondary">{{ helpText() }}</p>
      }
    </div>
  `,
  styles: [':host { display: block; position: relative; }'],
})
export class TemplateOrderSelectComponent {
  private readonly orders = inject(StoreOrdersService);
  private readonly timezone = injectTemplateTimezone();
  private readonly elementRef = inject(ElementRef<HTMLElement>);
  private readonly search$ = new Subject<string>();

  readonly label = input('Orden para la vista previa');
  readonly placeholder = input('Buscar por número o cliente...');
  readonly helpText = input('');
  readonly selected = model<TemplateSampleOrder | null>(null);

  protected readonly inputId = `template-order-select-${Math.random().toString(36).slice(2, 8)}`;
  protected readonly query = signal('');
  protected readonly results = signal<OrderResult[]>([]);
  protected readonly loading = signal(false);
  protected readonly failed = signal(false);
  protected readonly isOpen = signal(false);
  /** r4 H7 · listbox of the combobox and the option the arrows point at (-1: none). */
  protected readonly listId = `${this.inputId}-list`;
  protected readonly activeIndex = signal(-1);
  protected readonly activeOptionId = computed(() => {
    const order = this.isOpen() ? this.results()[this.activeIndex()] : undefined;
    return order ? `${this.listId}-${order.id}` : null;
  });

  constructor() {
    this.search$
      .pipe(
        debounceTime(SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        tap(() => {
          this.loading.set(true);
          this.failed.set(false);
        }),
        switchMap((term) =>
          this.orders
            .getOrders({ page: 1, limit: RESULTS_LIMIT, ...(term.trim() ? { search: term.trim() } : {}) })
            .pipe(
              map((response) => ({ ok: true as const, results: (response?.data ?? []).map((o) => toResult(o, this.timezone())) })),
              catchError(() => of({ ok: false as const, results: [] as OrderResult[] })),
            ),
        ),
        takeUntilDestroyed(inject(DestroyRef)),
      )
      .subscribe((outcome) => {
        this.loading.set(false);
        this.failed.set(!outcome.ok);
        this.results.set(outcome.results);
        this.activeIndex.set(-1);
      });
  }

  /** Combobox keys: arrows move through the results, Enter picks, Escape closes. */
  protected onKeydown(event: KeyboardEvent): void {
    const count = this.results().length;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        if (!this.isOpen()) this.openDropdown();
        if (!count) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const current = this.activeIndex();
        this.activeIndex.set(current < 0 ? (step > 0 ? 0 : count - 1) : (current + step + count) % count);
        return;
      }
      case 'Enter': {
        const order = this.isOpen() ? this.results()[this.activeIndex()] : undefined;
        if (!order) return;
        event.preventDefault();
        this.select(order);
        return;
      }
      case 'Escape':
        if (this.isOpen()) event.preventDefault();
        this.isOpen.set(false);
        this.activeIndex.set(-1);
        return;
    }
  }

  @HostListener('document:click', ['$event'])
  protected onDocumentClick(event: MouseEvent): void {
    if (this.isOpen() && !this.elementRef.nativeElement.contains(event.target as Node)) this.isOpen.set(false);
  }

  protected onQueryChange(term: string): void {
    this.query.set(term);
    this.isOpen.set(true);
    this.search$.next(term);
  }

  protected openDropdown(): void {
    this.isOpen.set(true);
    this.search$.next(this.query());
  }

  protected select(order: OrderResult): void {
    this.selected.set({ id: order.id, label: order.label });
    this.query.set('');
    this.results.set([]);
    this.isOpen.set(false);
  }

  protected clear(): void {
    this.selected.set(null);
    this.query.set('');
    this.results.set([]);
  }
}

function toResult(order: Order, timezone?: string): OrderResult {
  const customer = order.users;
  const name =
    order.customer_alias?.trim() ||
    customer?.legal_name?.trim() ||
    [customer?.first_name, customer?.last_name].filter(Boolean).join(' ').trim() ||
    'Consumidor final';
  const number = order.order_number || `#${order.id}`;
  const date = formatTemplateDate(order.created_at, timezone);
  return {
    id: Number(order.id),
    label: `Orden ${number} · ${name}`,
    detail: date,
  };
}
