import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { DocumentPrintService } from '../../../../../shared/services/print';
import {
  PosCashRegisterService,
  SessionProductsResult,
  CashSessionCloseReport,
} from '../services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import {
  CashSessionProductsComponent,
  formatProductQuantity,
  reconciliationNote,
} from './cash-session-products.component';
import { getReportById } from '../../reports/config/report-registry';
import { cashSessionOptionLabel } from '../../reports/pages/generic-report-page/generic-report-page.component';

/** QUI-1288 — «Productos vendidos» por sesión de caja (pantalla, ticket y filtros). */

const fmt = (n: number) => `$${n}`;

const RESULT: SessionProductsResult = {
  session: { id: 77, status: 'closed', register: { id: 1, name: 'Caja 1' } },
  rows: [
    {
      row_key: 'p1||', product_id: 1, product_variant_id: null, product_name: 'Café', variant_name: null,
      sku: 'CAF', unit: null, sold_quantity: 3, returned_quantity: 1, net_quantity: 2,
      gross_amount: 6000, discount_amount: 0, tax_amount: 0, net_amount: 6000, sold_amount: 9000, returned_amount: 3000,
    },
    {
      row_key: 'p2||kg', product_id: 2, product_variant_id: null, product_name: 'Queso', variant_name: null,
      sku: null, unit: 'kg', sold_quantity: 0.75, returned_quantity: 0, net_quantity: 0.75,
      gross_amount: 10000, discount_amount: 1000, tax_amount: 1710, net_amount: 10710, sold_amount: 10710, returned_amount: 0,
    },
  ],
  visible_totals: {
    mixed_units: true,
    sold_quantity: 3.75, returned_quantity: 1, net_quantity: 2.75, gross_amount: 16000,
    discount_amount: 1000, tax_amount: 1710, net_amount: 16710, sold_amount: 19710, returned_amount: 3000,
  },
  totals: {
    mixed_units: true,
    sold_quantity: 3.75, returned_quantity: 1, net_quantity: 2.75, gross_amount: 16000,
    discount_amount: 1000, tax_amount: 1710, net_amount: 16710, sold_amount: 19710, returned_amount: 3000,
  },
  orders_count: 3,
  reconciliation: { close_sales_amount: 19710, products_sold_amount: 19710, difference: 0, matches: true, causes: [] },
};

describe('QUI-1288 · productos vendidos por sesión', () => {
  describe('textos', () => {
    it('cantidad con unidad (por peso) o «und»', () => {
      expect(formatProductQuantity(2, null)).toBe('2 und');
      expect(formatProductQuantity(0.75, 'kg')).toBe('0,75 kg');
    });

    it('cuadre: confirma o explica la diferencia en una línea', () => {
      expect(reconciliationNote(RESULT.reconciliation, fmt)).toContain('Cuadra con las ventas del cierre');
      const note = reconciliationNote(
        {
          close_sales_amount: 21000, products_sold_amount: 19000, difference: -2000, matches: false,
          causes: [
            { kind: 'registered_here_not_collected', count: 1, amount: 2000 },
            { kind: 'collected_here_registered_elsewhere', count: 2, amount: -4000 },
          ],
        },
        fmt,
      );
      expect(note).toContain('1 venta a crédito o sin cobro en caja registrada aquí (+$2000)');
      expect(note).toContain('2 cobros de ventas de otras sesiones (−$4000)');
      expect(note.split('\n').length).toBe(1);
    });
  });

  describe('pantalla', () => {
    let getSessionProducts: jasmine.Spy;
    let exportSessionProducts: jasmine.Spy;

    beforeEach(() => {
      jasmine.clock().install();
      // debounceTime compara con Date.now(): el reloj falso debe moverlo.
      jasmine.clock().mockDate(new Date(2026, 11, 17));
      getSessionProducts = jasmine.createSpy('getSessionProducts').and.returnValue(of(RESULT));
      exportSessionProducts = jasmine.createSpy('exportSessionProducts').and.returnValue(of(new Blob()));
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          { provide: PosCashRegisterService, useValue: { getSessionProducts, exportSessionProducts } },
          { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
          { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
        ],
      });
      TestBed.overrideComponent(CashSessionProductsComponent, { set: { template: '' } });
    });
    afterEach(() => jasmine.clock().uninstall());

    function render() {
      const fixture = TestBed.createComponent(CashSessionProductsComponent);
      fixture.componentRef.setInput('sessionId', 77);
      fixture.detectChanges();
      TestBed.tick();
      jasmine.clock().tick(350);
      return fixture.componentInstance;
    }

    it('con unidades mezcladas (und y kg) el pie no suma cantidades', () => {
      const c = render();
      expect(c.totalQty(RESULT.visible_totals, 'net_quantity')).toBe('—');
      expect(c.totalQty({ ...RESULT.visible_totals, mixed_units: false }, 'net_quantity')).toBe('2,75');
    });

    it('cuadre: la venta con anticipo cobrado en otra sesión se explica', () => {
      const note = reconciliationNote(
        {
          close_sales_amount: 17000, products_sold_amount: 22000, difference: 5000, matches: false,
          causes: [{ kind: 'service_deposit_orders', count: 1, amount: 5000 }],
        },
        fmt,
      );
      expect(note).toContain('1 venta con anticipo cobrado en otra sesión, que el cierre no cuenta (+$5000)');
    });

    it('pide los productos de la sesión y expone filas, totales y cuadre', () => {
      const c = render();
      expect(getSessionProducts).toHaveBeenCalledWith(77, { search: '', sort: 'amount_desc' });
      expect(c.result()?.rows.length).toBe(2);
      expect(c.note()).toContain('Cuadra');
    });

    it('la búsqueda y el orden viajan al servidor; el Excel usa los mismos', () => {
      const c = render();
      c.search.set(' caf ');
      c.sort.set('quantity_desc');
      TestBed.tick();
      jasmine.clock().tick(350);
      expect(getSessionProducts).toHaveBeenCalledWith(77, { search: 'caf', sort: 'quantity_desc' });
      spyOn(window.URL, 'createObjectURL').and.returnValue('blob:x');
      spyOn(window.URL, 'revokeObjectURL');
      spyOn(HTMLAnchorElement.prototype, 'click');
      c.exportXlsx();
      expect(exportSessionProducts).toHaveBeenCalledWith(77, { search: 'caf', sort: 'quantity_desc' });
    });
  });

  describe('cierre impreso (ticket local)', () => {
    function service() {
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          { provide: CurrencyFormatService, useValue: { format: (n: number) => `$${n}` } },
          { provide: DocumentPrintService, useValue: {} },
          { provide: AuthFacade, useValue: { user: () => null } },
          { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        ],
      });
      return TestBed.inject(CashSessionReportPrintService);
    }

    const report = (extra: Partial<CashSessionCloseReport> = {}): CashSessionCloseReport =>
      ({
        session: {
          id: 77, status: 'closed', register: { id: 1, name: 'Caja 1', code: null },
          opened_by: null, closed_by: null, opened_at: '2026-12-17T13:00:00Z', closed_at: null, closing_notes: null,
        },
        currency: { code: 'COP', symbol: '$' },
        cash: {
          opening: 0, cash_sales: 0, cash_in: { count: 0, total: 0 }, cash_out: { count: 0, total: 0 },
          cash_refunds: { count: 0, total: 0 }, expected: 0, declared: null, difference: null,
        },
        payment_methods: [],
        sales: {
          orders_count: 0, payments_count: 0, subtotal: 0, discounts: 0, taxes: 0, shipping: 0, tips: 0,
          grand_total: 0, average_ticket: 0,
        },
        refunds: { count: 0, total: 0, by_method: [], payment_cancellations: { count: 0, total: 0 } },
        discounts: { orders_with_discount: 0, total: 0, promotions: [], coupons: [], other: { count: 0, total: 0 } },
        generated_at: '2026-12-17T23:00:00Z',
        ...extra,
      }) as unknown as CashSessionCloseReport;

    it('sin la opción no agrega nada', () => {
      expect(service().buildBody(report())).not.toContain('Productos vendidos');
    });

    it('con la opción agrega producto, cantidad neta y monto neto', () => {
      const html = service().buildBody(
        report({
          products_sold: {
            rows: [{ name: 'Café', unit: null, net_quantity: 2, net_amount: 6000 }],
            totals: { net_quantity: 2, net_amount: 6000 },
          },
        }),
      );
      expect(html).toContain('Productos vendidos');
      expect(html).toContain('2 Café');
      expect(html).toContain('$6000');
      expect(html).toContain('Total productos');
    });
  });

  describe('«Por Producto»', () => {
    it('declara los filtros Caja y Sesión de caja y las columnas de devolución', () => {
      const r = getReportById('sales-by-product')!;
      expect(r.dataFilters?.map((f) => [f.key, f.optionsSource])).toEqual([
        ['cash_register_id', 'cash_registers'],
        ['cash_session_id', 'cash_sessions'],
      ]);
      expect(r.trackKey).toBe('row_key');
      expect(r.columns.map((c) => c.key)).toContain('units_returned');
      expect(r.columns.map((c) => c.key)).toContain('net_amount');
    });

    it('etiqueta de la sesión: caja, número, apertura y cajero', () => {
      const label = cashSessionOptionLabel(
        {
          id: 42, cash_register_id: 1, register_name: 'Caja 1', status: 'open',
          opened_at: '2026-12-17T13:00:00Z', closed_at: null, opened_by_name: 'Ana Ruiz',
        },
        'America/Bogota',
      );
      expect(label).toContain('Caja 1 · #42 · ');
      expect(label).toContain('Ana Ruiz');
      expect(label).toContain('abierta');
    });
  });
});
