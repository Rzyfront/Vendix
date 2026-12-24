import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { combineLatest, of } from 'rxjs';
import { catchError, debounceTime, distinctUntilChanged, map, switchMap, tap } from 'rxjs/operators';
import { IconComponent } from '../../../../../shared/components';
import { CurrencyPipe, CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import {
  PosCashRegisterService,
  SessionProductRow,
  SessionProductSort,
  SessionProductTotals,
  SessionProductsResult,
} from '../services/pos-cash-register.service';

/** Cantidad legible: hasta 3 decimales (productos por peso). */
export function formatProductQuantity(value: number, unit: string | null): string {
  const text = (Number(value) || 0).toLocaleString('es-CO', { maximumFractionDigits: 3 });
  return `${text} ${unit ?? 'und'}`;
}

/**
 * Una línea que explica por qué «Productos vendidos» no cuadra con las ventas
 * del cierre (o confirma que cuadra). `fmt` formatea dinero.
 */
export function reconciliationNote(
  rec: SessionProductsResult['reconciliation'],
  fmt: (n: number) => string,
): string {
  if (rec.matches) {
    return `Cuadra con las ventas del cierre sin envíos ni propinas (${fmt(rec.close_sales_amount)}).`;
  }
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts = rec.causes.map((c) => {
    const amount = `${c.amount >= 0 ? '+' : '−'}${fmt(Math.abs(c.amount))}`;
    switch (c.kind) {
      case 'registered_here_not_collected':
        return `${plural(c.count, 'venta a crédito o sin cobro en caja registrada aquí', 'ventas a crédito o sin cobro en caja registradas aquí')} (${amount})`;
      case 'collected_here_registered_elsewhere':
        return `${plural(c.count, 'cobro de una venta de otra sesión', 'cobros de ventas de otras sesiones')} (${amount})`;
      case 'fully_refunded_orders':
        return `${plural(c.count, 'venta reembolsada por completo', 'ventas reembolsadas por completo')} que el cierre saca de ventas (${amount})`;
      case 'service_deposit_orders':
        return `${plural(c.count, 'venta con anticipo cobrado en otra sesión', 'ventas con anticipo cobrado en otra sesión')}, que el cierre no cuenta (${amount})`;
      default:
        return `redondeos o líneas devueltas antes de entregar (${amount})`;
    }
  });
  return `Difiere de las ventas del cierre sin envíos ni propinas (${fmt(rec.close_sales_amount)}) por: ${parts.join('; ')}.`;
}

const SORT_OPTIONS: { value: SessionProductSort; label: string }[] = [
  { value: 'amount_desc', label: 'Mayor monto' },
  { value: 'amount_asc', label: 'Menor monto' },
  { value: 'quantity_desc', label: 'Mayor cantidad' },
  { value: 'quantity_asc', label: 'Menor cantidad' },
];

/**
 * QUI-1288 — «Productos vendidos» del detalle de una sesión de caja. Las
 * cifras, la búsqueda y el orden vienen del servidor (mismo cálculo que el
 * Excel, el cierre impreso y «Por Producto» filtrado por sesión).
 */
@Component({
  selector: 'app-cash-session-products',
  standalone: true,
  imports: [IconComponent, CurrencyPipe],
  template: `
    <div class="csp">
      <div class="csp-toolbar">
        <label class="csp-search">
          <app-icon name="search" [size]="14"></app-icon>
          <input
            type="search"
            placeholder="Buscar por nombre o SKU"
            aria-label="Buscar producto por nombre o SKU"
            [value]="search()"
            (input)="search.set($any($event.target).value)"
          />
        </label>
        <select
          class="csp-sort"
          aria-label="Ordenar productos"
          [value]="sort()"
          (change)="sort.set($any($event.target).value)"
        >
          @for (o of sortOptions; track o.value) {
            <option [value]="o.value">{{ o.label }}</option>
          }
        </select>
        <button
          type="button"
          class="csp-export"
          [disabled]="!result() || exporting()"
          (click)="exportXlsx()"
        >
          <app-icon name="download" [size]="14"></app-icon>
          Excel
        </button>
      </div>

      @if (loading() && !result()) {
        <div class="csp-state">
          <app-icon name="loader" [size]="18" class="csp-spin"></app-icon>
          Cargando productos...
        </div>
      } @else if (failed()) {
        <div class="csp-state">
          No pudimos cargar los productos de la sesión.
          <button type="button" class="csp-link" (click)="reload()">Reintentar</button>
        </div>
      } @else if (result(); as res) {
        @if (res.rows.length === 0) {
          <div class="csp-state">
            {{ search().trim() ? 'Ningún producto coincide con la búsqueda.' : 'No hay productos vendidos en esta sesión.' }}
          </div>
        } @else {
          <!-- Computador: tabla -->
          <div class="csp-table-wrap">
            <table class="csp-table">
              <thead>
                <tr>
                  <th class="csp-left">Producto</th>
                  <th>Vendido</th>
                  <th>Devuelto</th>
                  <th>Neto</th>
                  <th>Bruto</th>
                  <th>Desc.</th>
                  <th>Imp.</th>
                  <th>Monto neto</th>
                </tr>
              </thead>
              <tbody>
                @for (r of res.rows; track r.row_key) {
                  <tr>
                    <td class="csp-left">
                      <span class="csp-name">{{ displayName(r) }}</span>
                      @if (r.sku) { <span class="csp-sku">{{ r.sku }}</span> }
                    </td>
                    <td>{{ qty(r.sold_quantity, r.unit) }}</td>
                    <td [class.csp-ret]="r.returned_quantity > 0">{{ qty(r.returned_quantity, r.unit) }}</td>
                    <td class="csp-strong">{{ qty(r.net_quantity, r.unit) }}</td>
                    <td>{{ r.gross_amount | currency }}</td>
                    <td>{{ r.discount_amount | currency }}</td>
                    <td>{{ r.tax_amount | currency }}</td>
                    <td class="csp-strong">{{ r.net_amount | currency }}</td>
                  </tr>
                }
              </tbody>
              <tfoot>
                <tr>
                  <td class="csp-left">Total</td>
                  <td>{{ totalQty(res.visible_totals, 'sold_quantity') }}</td>
                  <td>{{ totalQty(res.visible_totals, 'returned_quantity') }}</td>
                  <td>{{ totalQty(res.visible_totals, 'net_quantity') }}</td>
                  <td>{{ res.visible_totals.gross_amount | currency }}</td>
                  <td>{{ res.visible_totals.discount_amount | currency }}</td>
                  <td>{{ res.visible_totals.tax_amount | currency }}</td>
                  <td>{{ res.visible_totals.net_amount | currency }}</td>
                </tr>
              </tfoot>
            </table>
          </div>

          <!-- Celular: tarjetas -->
          <ul class="csp-cards">
            @for (r of res.rows; track r.row_key) {
              <li class="csp-card">
                <div class="csp-card-top">
                  <span class="csp-name">{{ displayName(r) }}</span>
                  <span class="csp-strong">{{ r.net_amount | currency }}</span>
                </div>
                @if (r.sku) { <span class="csp-sku">{{ r.sku }}</span> }
                <div class="csp-card-meta">
                  Vendido {{ qty(r.sold_quantity, r.unit) }}
                  · <span [class.csp-ret]="r.returned_quantity > 0">Devuelto {{ qty(r.returned_quantity, r.unit) }}</span>
                  · <b>Neto {{ qty(r.net_quantity, r.unit) }}</b>
                </div>
                <div class="csp-card-meta">
                  Bruto {{ r.gross_amount | currency }} · Desc. {{ r.discount_amount | currency }} · Imp. {{ r.tax_amount | currency }}
                </div>
              </li>
            }
            <li class="csp-card csp-card-total">
              <div class="csp-card-top">
                <span>
                  @if (res.visible_totals.mixed_units) {
                    Total
                  } @else {
                    Total ({{ num(res.visible_totals.net_quantity) }} netos)
                  }
                </span>
                <span>{{ res.visible_totals.net_amount | currency }}</span>
              </div>
            </li>
          </ul>
        }

        <p class="csp-note" data-testid="products-reconciliation">
          @if (res.totals.returned_amount > 0) {
            Devoluciones de la sesión: {{ res.totals.returned_amount | currency }}.
          }
          {{ note() }}
        </p>
      }
    </div>
  `,
  styles: [`
    .csp { display: flex; flex-direction: column; gap: 12px; }
    .csp-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .csp-search {
      flex: 1 1 200px; display: flex; align-items: center; gap: 6px;
      border: 1px solid var(--color-border); border-radius: 10px; padding: 6px 10px;
      color: var(--color-neutral-600); background: var(--color-surface);
    }
    .csp-search input { flex: 1; border: 0; outline: none; background: transparent; font-size: 14px; color: var(--color-text-primary); min-width: 0; }
    .csp-sort, .csp-export {
      border: 1px solid var(--color-border); border-radius: 10px; padding: 6px 10px;
      font-size: 14px; background: var(--color-surface); color: var(--color-text-primary);
    }
    .csp-export { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
    .csp-export:disabled { opacity: 0.5; cursor: default; }
    .csp-state { display: flex; align-items: center; justify-content: center; gap: 8px; padding: 24px 0; color: var(--color-neutral-600); font-size: 14px; }
    .csp-link { border: 0; background: none; color: var(--vx-primary-text, var(--color-primary)); text-decoration: underline; cursor: pointer; font-size: 14px; }
    .csp-spin { animation: csp-spin 0.8s linear infinite; }
    @keyframes csp-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .csp-spin { animation: none; } }
    .csp-table-wrap { border: 1px solid var(--color-border); border-radius: 12px; overflow: auto; max-height: 420px; }
    .csp-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .csp-table th, .csp-table td { padding: 8px 10px; text-align: right; white-space: nowrap; }
    .csp-table th { position: sticky; top: 0; background: var(--color-surface-secondary); color: var(--color-neutral-600); font-weight: 600; font-size: 12px; }
    .csp-table tbody tr + tr td { border-top: 1px solid var(--color-border); }
    .csp-table tfoot td { border-top: 2px solid var(--color-border); font-weight: 700; background: var(--color-surface-secondary); }
    .csp-table .csp-left { text-align: left; white-space: normal; }
    .csp-name { display: block; font-weight: 500; color: var(--color-text-primary); }
    .csp-sku { display: block; font-size: 12px; color: var(--color-neutral-600); }
    .csp-strong { font-weight: 700; }
    .csp-ret { color: var(--color-error-700); }
    .csp-cards { display: none; list-style: none; margin: 0; padding: 0; }
    .csp-card { border: 1px solid var(--color-border); border-radius: 12px; padding: 10px 12px; }
    .csp-card + .csp-card { margin-top: 8px; }
    .csp-card-top { display: flex; justify-content: space-between; gap: 8px; }
    .csp-card-meta { font-size: 12px; color: var(--color-neutral-600); margin-top: 4px; }
    .csp-card-total { font-weight: 700; background: var(--color-surface-secondary); }
    .csp-note { font-size: 12px; color: var(--color-neutral-600); margin: 0; }
    @media (max-width: 639px) {
      .csp-table-wrap { display: none; }
      .csp-cards { display: block; }
    }
  `],
})
export class CashSessionProductsComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly cashRegisterService = inject(PosCashRegisterService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly toast = inject(ToastService);

  readonly sessionId = input.required<number>();

  readonly sortOptions = SORT_OPTIONS;
  readonly search = signal('');
  readonly sort = signal<SessionProductSort>('amount_desc');
  readonly result = signal<SessionProductsResult | null>(null);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly exporting = signal(false);
  private readonly reloadTick = signal(0);

  readonly note = computed(() => {
    const res = this.result();
    return res ? reconciliationNote(res.reconciliation, (n) => this.currencyService.format(n)) : '';
  });

  constructor() {
    const search$ = toObservable(this.search).pipe(
      map((s) => s.trim()),
      debounceTime(300),
      distinctUntilChanged(),
    );
    combineLatest([
      toObservable(this.sessionId),
      search$,
      toObservable(this.sort),
      toObservable(this.reloadTick),
    ])
      .pipe(
        tap(() => {
          this.loading.set(true);
          this.failed.set(false);
        }),
        switchMap(([id, search, sort]) =>
          this.cashRegisterService.getSessionProducts(id, { search, sort }).pipe(
            catchError(() => of(null)),
          ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        this.loading.set(false);
        if (res) {
          this.result.set(res);
        } else {
          this.result.set(null);
          this.failed.set(true);
        }
      });
  }

  reload(): void {
    this.reloadTick.update((n) => n + 1);
  }

  displayName(r: SessionProductRow): string {
    return r.variant_name ? `${r.product_name} - ${r.variant_name}` : r.product_name;
  }

  qty(value: number, unit: string | null): string {
    return formatProductQuantity(value, unit);
  }

  /** Total de cantidad del pie; «—» si mezcla unidades (und con kg no se suman). */
  totalQty(
    t: SessionProductTotals,
    key: 'sold_quantity' | 'returned_quantity' | 'net_quantity',
  ): string {
    return t.mixed_units ? '—' : this.num(t[key]);
  }

  num(value: number): string {
    return (Number(value) || 0).toLocaleString('es-CO', { maximumFractionDigits: 3 });
  }

  exportXlsx(): void {
    if (this.exporting()) return;
    const id = this.sessionId();
    this.exporting.set(true);
    this.cashRegisterService
      .exportSessionProducts(id, { search: this.search().trim(), sort: this.sort() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `productos_sesion_${id}.xlsx`;
          a.click();
          window.URL.revokeObjectURL(url);
          this.exporting.set(false);
        },
        error: () => {
          this.toast.error('No se pudo exportar el Excel de productos');
          this.exporting.set(false);
        },
      });
  }
}
