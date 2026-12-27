import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { OrderStatsComponent } from '../components/order-stats';
import { OrderStats } from '../interfaces/order.interface';
import { OrdersComponent } from './orders.component';

/** V7 — las tarjetas de Órdenes solo muestran variaciones reales. */
describe('Órdenes de Venta — tarjetas de arriba', () => {
  const stats: OrderStats = {
    total_orders: 40,
    total_revenue: 0,
    pending_orders: 7,
    completed_orders: 30,
    cancelled_orders: 3,
    refunded_orders: 1,
    average_order_value: 0,
  };

  function loaded(data: OrderStats): OrderStats {
    const self = Object.create(OrdersComponent.prototype);
    Object.assign(self, {
      ordersService: { getOrderStats: () => of({ data }) },
      destroyRef: { onDestroy: () => () => undefined },
      orderStats: signal<OrderStats | null>(null),
    });
    self.loadOrderStats();
    return self.orderStats();
  }

  async function cards(data: OrderStats): Promise<string[]> {
    TestBed.configureTestingModule({
      imports: [OrderStatsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
      ],
    });
    const fixture = TestBed.createComponent(OrderStatsComponent);
    fixture.componentRef.setInput('stats', loaded(data));
    await fixture.whenStable();
    const host = fixture.nativeElement as HTMLElement;
    return Array.from(host.querySelectorAll('app-stats')).map((card) =>
      (card.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
  }

  it('muestra la variación que calculó el servidor y ninguna otra', async () => {
    const [orders, pending, completed] = await cards({ ...stats, orders_growth_rate: -12.34 });

    expect(orders).toContain('-12.3% vs mes ant.');
    expect(pending).not.toContain('%');
    expect(completed).not.toContain('%');
  });

  it('sin mes anterior para comparar no muestra ningún porcentaje', async () => {
    const all = await cards({ ...stats, orders_growth_rate: null });

    expect(all.length).toBe(4);
    expect(all.join(' ')).not.toContain('%');
  });

  it('un cambio de 0 % sí es un dato real', async () => {
    const [orders] = await cards({ ...stats, orders_growth_rate: 0 });

    expect(orders).toContain('+0.0% vs mes ant.');
  });
});
