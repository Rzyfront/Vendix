import { Component, computed, inject, input } from '@angular/core';

// Import shared components
import { StatsComponent } from '../../../../../../shared/components/index';
import { OrderStats } from '../../interfaces/order.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';

@Component({
  selector: 'app-order-stats',
  standalone: true,
  imports: [StatsComponent],
  templateUrl: './order-stats.component.html',
  styleUrls: ['./order-stats.component.scss'],
})
export class OrderStatsComponent {
  private currencyService = inject(CurrencyFormatService);

  readonly stats = input<OrderStats>({
    total_orders: 0,
    total_revenue: 0,
    pending_orders: 0,
    completed_orders: 0,
    cancelled_orders: 0,
    refunded_orders: 0,
    average_order_value: 0,
  });

  constructor() {
    // Asegurar que la moneda esté cargada
    this.currencyService.loadCurrency();
  }

  // Formatear número para visualización
  formatNumber(num: number | string): string {
    const numValue = typeof num === 'string' ? parseFloat(num) : num;
    if (numValue >= 1000000) {
      return (numValue / 1000000).toFixed(1) + 'M';
    } else if (numValue >= 1000) {
      return (numValue / 1000).toFixed(1) + 'K';
    }
    return numValue.toString();
  }

  // Formatear moneda para visualización con escala K/M
  // QUI-1017 — formateador central: "-$5.9M" (antes los negativos caían al
  // formato completo y los positivos ignoraban la posición del símbolo).
  formatCurrency(value: number | string): string {
    return this.currencyService.formatCompactStat(value);
  }

  /** Órdenes creadas este mes contra el mismo tramo del mes anterior; vacío sin base. */
  readonly ordersGrowthText = computed<string | undefined>(() => {
    const rate = this.stats().orders_growth_rate;
    if (rate == null) return undefined;
    return `${rate >= 0 ? '+' : ''}${rate.toFixed(1)}% vs mes ant.`;
  });
}
