import { DestroyRef } from '@angular/core';
import { Subject, of, throwError } from 'rxjs';
import {
  DISPATCHABLE_ORDERS_PAGE_SIZE,
  DispatchableOrdersPicker,
  DispatchableOrdersSource,
} from './dispatchable-orders-picker';
import { Order, OrderQuery } from '../../orders/interfaces/order.interface';

/**
 * QUI-1130 — «Crear desde órdenes» searches on the server, paginates and shows
 * the real total (before: one page of 50 filtered in memory).
 */
describe('DispatchableOrdersPicker (QUI-1130)', () => {
  const destroyRef = {
    onDestroy: () => () => undefined,
  } as unknown as DestroyRef;

  const order = (id: number, grand_total: number): Order =>
    ({ id, order_number: `ORD-${id}`, grand_total }) as unknown as Order;

  const page = (orders: Order[], total: number) => ({
    data: orders,
    pagination: { total, page: 1, limit: DISPATCHABLE_ORDERS_PAGE_SIZE },
  });

  function build(responses: unknown[]) {
    const calls: OrderQuery[] = [];
    const source: DispatchableOrdersSource = {
      getOrders: (query: OrderQuery) => {
        calls.push(query);
        const next = responses.shift();
        return next instanceof Error ? throwError(() => next) : of(next);
      },
    };
    const pageErrors: string[] = [];
    const picker = new DispatchableOrdersPicker(source, destroyRef, (m) =>
      pageErrors.push(m),
    );
    return { picker, calls, pageErrors };
  }

  it('asks the server for one page of dispatchable orders and shows the real total', () => {
    const { picker, calls } = build([page([order(1, 100), order(2, 50)], 73)]);

    picker.ensureLoaded();

    expect(calls).toEqual([
      {
        dispatchable: true,
        search: undefined,
        page: 1,
        limit: DISPATCHABLE_ORDERS_PAGE_SIZE,
      },
    ]);
    expect(picker.orders().map((o) => o.id)).toEqual([1, 2]);
    expect(picker.total()).toBe(73);
    expect(picker.totalPages()).toBe(5);
    expect(picker.loading()).toBeFalse();
  });

  it('loads only once when the mode is opened again', () => {
    const { picker, calls } = build([page([order(1, 100)], 1)]);

    picker.ensureLoaded();
    picker.ensureLoaded();

    expect(calls.length).toBe(1);
  });

  it('searches on the server and goes back to page 1', () => {
    const { picker, calls } = build([
      page([order(1, 100)], 40),
      page([order(3, 10)], 40),
      page([order(9, 5)], 1),
    ]);

    picker.ensureLoaded();
    picker.onPageChange(2);
    picker.onSearch('  carlos ');

    expect(calls[2]).toEqual({
      dispatchable: true,
      search: 'carlos',
      page: 1,
      limit: DISPATCHABLE_ORDERS_PAGE_SIZE,
    });
    expect(picker.page()).toBe(1);
    expect(picker.total()).toBe(1);
    expect(picker.orders().map((o) => o.id)).toEqual([9]);
  });

  it('keeps the total of selected orders across pages and searches', () => {
    const { picker } = build([
      page([order(1, 100)], 20),
      page([order(2, 50)], 20),
      page([order(3, 7)], 1),
    ]);

    picker.ensureLoaded();
    picker.onPageChange(2);
    picker.onSearch('x');

    expect(picker.totalOf([1, 2])).toBe(150);
    expect(picker.knownOrder(1)?.order_number).toBe('ORD-1');
  });

  it('shows the error state when the first page fails', () => {
    const { picker } = build([new Error('Sin conexión')]);

    picker.ensureLoaded();

    expect(picker.error()).toBe('Sin conexión');
    expect(picker.orders()).toEqual([]);
    expect(picker.total()).toBe(0);
  });

  it('keeps the current page and warns when a later page fails', () => {
    const { picker, pageErrors } = build([
      page([order(1, 100)], 20),
      new Error('Falló la página'),
    ]);

    picker.ensureLoaded();
    picker.onPageChange(2);

    expect(pageErrors).toEqual(['Falló la página']);
    expect(picker.page()).toBe(1);
    expect(picker.orders().map((o) => o.id)).toEqual([1]);
    expect(picker.error()).toBeNull();
  });

  it('ignores a stale response of a previous request', () => {
    const slow = new Subject<unknown>();
    const calls: OrderQuery[] = [];
    let n = 0;
    const source: DispatchableOrdersSource = {
      getOrders: (query: OrderQuery) => {
        calls.push(query);
        n += 1;
        return n === 1 ? slow.asObservable() : of(page([order(5, 1)], 1));
      },
    };
    const picker = new DispatchableOrdersPicker(
      source,
      destroyRef,
      () => undefined,
    );

    picker.ensureLoaded();
    picker.onSearch('nuevo');
    slow.next(page([order(1, 100)], 99));

    expect(picker.orders().map((o) => o.id)).toEqual([5]);
    expect(picker.total()).toBe(1);
  });
});
