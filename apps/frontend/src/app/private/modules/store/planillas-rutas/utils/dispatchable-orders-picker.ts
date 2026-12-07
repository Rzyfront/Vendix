import { DestroyRef, computed, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription } from 'rxjs';
import { Order, OrderQuery } from '../../orders/interfaces/order.interface';

/** Same page size as the available-notes picker (Modo A). */
export const DISPATCHABLE_ORDERS_PAGE_SIZE = 15;

/** The only call of `OrdersService` the picker needs (easy to stub in specs). */
export interface DispatchableOrdersSource {
  getOrders(query: OrderQuery): Observable<unknown>;
}

/**
 * QUI-1130 — «Crear desde órdenes» (Modo B) picker shared by the planilla
 * wizard and the «Agregar remisiones» modal.
 *
 * Before: one request of 50 dispatchable orders filtered in memory, so the
 * 51st order never showed up and the header counted only the loaded page.
 * Now the server searches (`search`), paginates (`page`/`limit`) and returns
 * the real `pagination.total`, same as the available-notes picker.
 *
 * Selection lives in the host component; the picker remembers every order it
 * has seen so the selected total stays right across pages and searches.
 */
export class DispatchableOrdersPicker {
  readonly pageSize = DISPATCHABLE_ORDERS_PAGE_SIZE;
  /** Orders of the current page. */
  readonly orders = signal<Order[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly search = signal('');
  readonly page = signal(1);
  /** Real total of dispatchable orders for the current search. */
  readonly total = signal(0);
  readonly totalPages = computed<number>(() =>
    Math.max(1, Math.ceil(this.total() / this.pageSize)),
  );

  private readonly known = signal<Map<number, Order>>(new Map());
  private requested = false;
  private request?: Subscription;

  constructor(
    private readonly source: DispatchableOrdersSource,
    private readonly destroyRef: DestroyRef,
    private readonly onPageError: (message: string) => void,
  ) {}

  /** Loads the first page the first time the mode is opened (lazy). */
  ensureLoaded(): void {
    if (!this.requested) this.reload();
  }

  /** First page for the current search (also the retry of the error state). */
  reload(): void {
    this.fetch(1);
  }

  /** Server search (debounced by `app-inputsearch`); back to page 1. */
  onSearch(term: string): void {
    const next = (term ?? '').trim();
    if (next === this.search()) return;
    this.search.set(next);
    this.reload();
  }

  /** Page change from `app-pagination`. Selection is untouched. */
  onPageChange(page: number): void {
    if (page < 1 || page === this.page()) return;
    this.fetch(page);
  }

  /** An order already seen in any page/search (to resolve the selection). */
  knownOrder(id: number): Order | undefined {
    return this.known().get(id);
  }

  /** Sum of `grand_total` of the given ids among the orders already seen. */
  totalOf(ids: readonly number[]): number {
    const byId = this.known();
    return ids.reduce(
      (sum, id) => sum + Number(byId.get(id)?.grand_total || 0),
      0,
    );
  }

  /**
   * Requests one page. Cancels the previous request so a stale response
   * (another search or page) never overwrites the list. A failed first page
   * shows the error state; a failed later page keeps the current one.
   */
  private fetch(page: number): void {
    this.requested = true;
    this.request?.unsubscribe();
    this.loading.set(true);
    this.error.set(null);
    this.request = this.source
      .getOrders({
        dispatchable: true,
        search: this.search() || undefined,
        page,
        limit: this.pageSize,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const { list, total } = readPage(res);
          const lastPage = Math.max(1, Math.ceil(total / this.pageSize));
          // The list shrank (orders were dispatched meanwhile) and this page
          // no longer exists: go to the last page that has data.
          if (list.length === 0 && page > lastPage) {
            this.fetch(lastPage);
            return;
          }
          this.remember(list);
          this.orders.set(list);
          this.total.set(total);
          this.page.set(page);
          this.loading.set(false);
        },
        error: (e: { message?: string } | null) => {
          if (page === 1) {
            this.orders.set([]);
            this.total.set(0);
            this.page.set(1);
            this.error.set(
              e?.message ?? 'No se pudieron cargar las órdenes despachables.',
            );
          } else {
            this.onPageError(
              e?.message ?? 'No se pudo cargar esa página de órdenes.',
            );
          }
          this.loading.set(false);
        },
      });
  }

  private remember(list: Order[]): void {
    if (list.length === 0) return;
    this.known.update((prev) => {
      const next = new Map(prev);
      for (const order of list) next.set(order.id, order);
      return next;
    });
  }
}

/**
 * `OrdersService.getOrders` already unwraps the envelope → `{ data, pagination }`.
 * Tolerates a bare array (total = its length).
 */
function readPage(res: unknown): { list: Order[]; total: number } {
  if (Array.isArray(res)) return { list: res as Order[], total: res.length };
  const body = res as
    | { data?: unknown; pagination?: { total?: number } }
    | null
    | undefined;
  const list = Array.isArray(body?.data) ? (body!.data as Order[]) : [];
  const total = Number(body?.pagination?.total ?? list.length);
  return { list, total: Number.isFinite(total) ? total : list.length };
}
