import {Component, inject, signal, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NgClass } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import {
  CardComponent,
  IconComponent,
  ButtonComponent,
} from '../../../../../../shared/components/index';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

interface FlowStatus {
  key: string;
  label: string;
  icon: string;
  enabled: boolean;
}

const FLOW_DEFINITIONS: Array<{ key: string; label: string; icon: string }> = [
  { key: 'invoicing', label: 'Facturación', icon: 'file-text' },
  { key: 'payments', label: 'Pagos', icon: 'credit-card' },
  { key: 'expenses', label: 'Gastos', icon: 'trending-down' },
  { key: 'payroll', label: 'Nómina', icon: 'users' },
  { key: 'credit_sales', label: 'Ventas a Crédito', icon: 'file-plus' },
  { key: 'inventory', label: 'Inventario / COGS', icon: 'package' },
  { key: 'returns', label: 'Devoluciones', icon: 'rotate-ccw' },
  { key: 'purchases', label: 'Compras', icon: 'shopping-cart' },
  { key: 'layaway', label: 'Plan Separe', icon: 'clock' },
  { key: 'fixed_assets', label: 'Activos Fijos', icon: 'hard-drive' },
  { key: 'withholding', label: 'Retenciones', icon: 'percent' },
  { key: 'settlements', label: 'Liquidaciones', icon: 'user-minus' },
  { key: 'wallet', label: 'Wallet', icon: 'wallet' },
  { key: 'cash_register', label: 'Caja Registradora', icon: 'calculator' },
  { key: 'stock_transfers', label: 'Transferencias', icon: 'repeat' },
  { key: 'commissions', label: 'Comisiones', icon: 'award' },
  { key: 'ar_ap', label: 'CxC / CxP', icon: 'file-input' },
  { key: 'installments', label: 'Cuotas de Crédito', icon: 'calendar-check' },
];

@Component({
  selector: 'vendix-accounting-flows',
  standalone: true,
  imports: [CardComponent, IconComponent, ButtonComponent,
    NgClass,
  ],
  templateUrl: './accounting-flows.component.html',
})
export class AccountingFlowsComponent {
  private destroyRef = inject(DestroyRef);
  private http = inject(HttpClient);
  // F4-R6: the automatic accounting plan notice moved to the accounting shell
  // (every tab), so Flujos no longer paints its own copy.

  readonly flows = signal<FlowStatus[]>([]);
  readonly loading = signal(true);
  readonly total_active_flows = signal(0);
  readonly total_disabled_flows = signal(0);
  readonly total_entries_today = signal(0);
  readonly recent_entries = signal<any[]>([]);
  /**
   * permisos-roles F2: a 403 on `GET /store/settings` is a missing
   * `store:settings:read`, not "every flow is active". Never paint fake data.
   */
  readonly loadError = signal<'forbidden' | 'failed' | null>(null);

  constructor() {
    this.loadData();
  }

  async loadData(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);

    try {
      const res = await firstValueFrom(this.http.get<any>(`${environment.apiUrl}/store/settings`));
      const settings = res?.data?.settings || res?.data || res;
      const flows = settings?.module_flows?.accounting || settings?.accounting_flows || {};
      const built = FLOW_DEFINITIONS.map((def) => ({
        ...def,
        enabled: flows[def.key] !== false,
      }));
      this.flows.set(built);
      this.total_active_flows.set(built.filter((f) => f.enabled).length);
      this.total_disabled_flows.set(built.filter((f) => !f.enabled).length);
      this.loading.set(false);
    } catch (err: unknown) {
      this.flows.set([]);
      this.total_active_flows.set(0);
      this.total_disabled_flows.set(0);
      this.loadError.set(
        (err as { status?: number } | null)?.status === 403 ? 'forbidden' : 'failed',
      );
      this.loading.set(false);
    }

    try {
      const res = await firstValueFrom(
        this.http.get<any>(`${environment.apiUrl}/store/accounting/journal-entries`, {
          params: { limit: '10', page: '1' },
        }),
      );
      const entries = res?.data || [];
      this.recent_entries.set(entries.filter((e: any) => e.entry_type?.startsWith('auto_')).slice(0, 8));
      const today = toLocalDateString();
      this.total_entries_today.set(entries.filter(
        (e: any) => e.entry_type?.startsWith('auto_') && e.created_at?.startsWith(today),
      ).length);
    } catch {
      // swallow - no handler previamente definido para este request
    }
  }

  getEntryTypeLabel(entry_type: string): string {
    const labels: Record<string, string> = {
      auto_invoice: 'Factura', auto_payment: 'Pago', auto_expense: 'Gasto',
      auto_payroll: 'Nómina', auto_inventory: 'Inventario', auto_return: 'Devolución',
      auto_purchase: 'Compra', auto_depreciation: 'Depreciación',
      auto_installment_payment: 'Cuota', adjustment: 'Ajuste', manual: 'Manual',
    };
    return labels[entry_type] || entry_type;
  }

  formatDate(date: string): string {
    if (!date) return '-';
    return new Date(date).toLocaleString('es-CO', panelHour({ day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }));
  }
}
