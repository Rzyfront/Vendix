import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { of, Subject } from 'rxjs';
import { CurrencyFormatService } from './app/shared/pipes/currency/currency.pipe';
import { StoreSettingsFacade } from './app/core/store/store-settings/store-settings.facade';
import { InventoryService } from './app/private/modules/store/inventory/services/inventory.service';
import { StoreOrdersService } from './app/private/modules/store/orders/services/store-orders.service';
import { AnalyticsService } from './app/private/modules/store/analytics/services/analytics.service';
import { OrderRefundModalComponent } from './app/private/modules/store/orders/components/order-refund-modal/order-refund-modal.component';
import { OrderReturnDecisionsComponent } from './app/private/modules/store/orders/components/order-return-decisions/order-return-decisions.component';
import { ReturnsWithoutRefundComponent } from './app/private/modules/store/analytics/pages/financial/returns-without-refund.component';

document.documentElement.classList.remove('vendix-prerender-hidden');
const names = ['Vaso térmico 500 ml', 'Camiseta básica talla M', 'Audífonos inalámbricos'];
const prices = [35000, 48000, 120000];
const query = new URLSearchParams(location.search);
const view = query.get('v') ?? 'modal';
const short = query.has('short');
const lines = names.map((_, i) => ({
  order_item_id: i + 1, available: 1, returnable: 1, decidable: 1, held: 1, pending_replacement: 0,
  is_delivered: true, replaceable: short ? 0 : 5, is_serialized: false, serials_per_unit: 0,
  sold_serials: [], available_serials: [],
}));
const row = (id: number, extra: object) => ({
  id, order_id: 42, order_item_id: id, refund_id: null, quantity: 1, notes: null,
  reason: 'Producto en mal estado', replacement_serials: null, replacement_at: null,
  created_at: '2026-12-25T15:00:00.000Z',
  order_items: { product_name: names[(id - 1) % 3], variant_sku: null, variant_attributes: null },
  decided_by: { id: 9, first_name: 'Ana', last_name: 'Ríos' }, replaced_by: null, ...extra,
});
const orders = {
  getOrderRefunds: () => of([]),
  getReturnOptions: () => of({ version: '0:0', is_open: true, lines }),
  getAvailableRefundMethods: () =>
    of({
      methods: [
        { value: 'cash', label: 'Efectivo', icon: 'banknote', available: true },
        { value: 'bank_transfer', label: 'Transferencia', icon: 'landmark', available: true },
      ],
      bank_accounts: [],
    }),
  previewRefund: (_: string, dto: { items: Array<{ order_item_id: number }> }) => {
    const total = dto.items.reduce((sum, item) => sum + prices[item.order_item_id - 1], 0);
    return of({
      items: dto.items.map((item) => ({
        ...item, product_name: names[item.order_item_id - 1], quantity: 1,
        refund_amount: prices[item.order_item_id - 1],
      })),
      subtotal_refund: total, tax_refund: 0, shipping_refund: 0, total_refund: total,
      is_full_refund: false, already_refunded: 0, max_refundable: 203000,
    });
  },
  decideReturn: () => new Subject(),
  getMoneyRefundOptions: () =>
    of({
      now: { total: 203000, paid: 203000, balance: 0 }, blocked_reason: null, debts: [],
      payments: [{
        id: 7, label: 'Efectivo', available: 203000, original_whole_only: false,
        methods: [
          { value: 'cash', label: 'Efectivo', icon: 'banknote', available: true },
          { value: 'bank_transfer', label: 'Transferencia', icon: 'landmark', available: true },
        ],
      }],
    }),
  previewMoneyRefund: (_: string, { amount }: { amount: number }) =>
    of({
      now: { total: 203000, paid: 203000, balance: 0 },
      owed: { total: 203000, paid: 203000 - amount, balance: amount },
      discount: { total: 203000 - amount, paid: 203000 - amount, balance: 0 },
      cash: amount, discount_blocked_reason: null, discount_closes_order: false,
    }),
  getReturnDecisions: () =>
    of([
      row(3, { decision: 'replace', inventory_action: 'write_off', replacement_status: 'pending' }),
      row(1, { decision: 'replace', inventory_action: 'write_off', replacement_status: 'delivered' }),
      row(2, {
        decision: 'customer_assumes', inventory_action: 'no_return', replacement_status: null,
        reason: 'Se manchó en casa',
      }),
    ]),
};
const reportRow = (id: number, extra: object) => ({
  id, created_at: '2026-12-25T15:00:00.000Z', order_id: 42, order_number: 'V-1042', quantity: 1,
  product_name: names[id - 1], reason: 'Producto en mal estado', store_cost: 0, decided_by: 'Ana Ríos',
  ...extra,
});
const money = new Intl.NumberFormat('es-CO');

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [OrderRefundModalComponent, OrderReturnDecisionsComponent, ReturnsWithoutRefundComponent],
  template: `
    @if (view === 'modal') {
      <app-order-refund-modal [isOpen]="true" [order]="order" />
    } @else if (view === 'card') {
      <div class="p-4 max-w-xl"><app-order-return-decisions [orderId]="42" [canAct]="true" /></div>
    } @else {
      <div class="p-4"><vendix-returns-without-refund [dateRange]="range" [summary]="summary" /></div>
    }
  `,
})
class CapComponent {
  readonly view = view;
  readonly range = { start_date: '2026-12-01', end_date: '2026-12-25' } as never;
  readonly summary = { replaced_units: 3, pending_units: 1, customer_units: 1, store_cost: 54000 };
  readonly order = {
    id: 42, order_number: 'V-1042', customer_id: 5, state: 'finished', grand_total: 203000,
    total_paid: 203000,
    order_items: names.map((product_name, i) => ({
      id: i + 1, product_name, quantity: 1, unit_price: prices[i], total_price: prices[i],
      products: { product_type: 'physical' },
    })),
  } as never;
}

bootstrapApplication(CapComponent, {
  providers: [
    provideZonelessChangeDetection(),
    { provide: StoreOrdersService, useValue: orders },
    {
      provide: InventoryService,
      useValue: {
        getLocations: () => of({ data: [{ id: 7, name: 'Principal', code: 'MAIN', is_default: true }] }),
      },
    },
    { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
    {
      provide: AnalyticsService,
      useValue: {
        getReturnsWithoutRefundList: () =>
          of({
            data: [
              reportRow(3, { decision: 'replace', replacement_status: 'pending' }),
              reportRow(2, {
                decision: 'customer_assumes', replacement_status: null, reason: 'Se manchó en casa',
              }),
              reportRow(1, {
                decision: 'replace', replacement_status: 'delivered', reason: 'Llegó roto',
                quantity: 3, store_cost: 54000, order_number: 'V-1040',
              }),
            ],
            meta: { total: 3 },
          }),
      },
    },
    {
      provide: CurrencyFormatService,
      useValue: {
        loadCurrency: () => Promise.resolve(null),
        format: (value: number) => '$' + money.format(value),
        currencyDecimals: signal(0),
        currencyFormatStyle: signal('dot_comma'),
        currentCurrency: signal(null),
        resolution: signal('ready'),
      },
    },
  ],
}).catch((error) => console.error(error));
