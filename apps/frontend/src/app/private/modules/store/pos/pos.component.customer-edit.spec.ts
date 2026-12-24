import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { PosComponent } from './pos.component';
import { PosCartService } from './services/pos-cart.service';
import { PosProductService } from './services/pos-product.service';
import { PosApiService } from './services/pos-api.service';
import { PosSaleUnitService } from './services/pos-sale-unit.service';
import { PosStationBookingService } from './services/pos-station-booking.service';
import { PriceResolverService } from '../../../../shared/services/pricing';
import { PriceTierCacheService } from '../price-tiers/services/price-tier-cache.service';
import { WithholdingTaxService } from '../withholding-tax/services/withholding-tax.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';

/**
 * QUI-1255 (revisión r2, H9) — enlace del padre: lo que emite el checkout al
 * guardar «Editar datos del cliente» llega a la venta con el carrito REAL.
 */
describe('POS cliente editado desde el checkout (QUI-1255)', () => {
  const camila = {
    id: 99, email: 'camila@test.co', first_name: 'Camila', last_name: 'Torres', phone: '3001112233',
    created_at: new Date('2026-01-01'), updated_at: new Date('2026-12-01T10:00:00Z'),
  };
  const edited = { ...camila, phone: '3009998877', updated_at: new Date('2026-12-14T18:00:00Z') };

  const harness = () => {
    TestBed.configureTestingModule({
      providers: [
        PosCartService,
        { provide: PosProductService, useValue: {} },
        { provide: PosApiService, useValue: {} },
        { provide: PosSaleUnitService, useValue: {} },
        { provide: PriceResolverService, useValue: {} },
        { provide: PriceTierCacheService, useValue: {} },
        {
          provide: WithholdingTaxService,
          useValue: { previewWithholding: () => of({ lines: [], total_withholding: 0 }) },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
        { provide: StoreSettingsFacade, useValue: { settings: () => ({}) } },
        { provide: PosStationBookingService, useValue: {} },
      ],
    });
    const cartService = TestBed.inject(PosCartService);
    cartService
      .loadFromOrder({
        id: 777, order_number: 'ORD-1255', notes: 'sin cebolla', users: camila,
        order_promotions: [], coupon_uses: [],
        order_items: [{
          product_id: 1, product_name: 'Producto 1', quantity: 2, unit_price: 75000, final_unit_price: 75000,
          total_price: 150000, tax_amount_item: 0,
          products: { id: '1', name: 'Producto 1', sku: 'SKU-1', price: 75000, final_price: 75000 },
        }],
      })
      .subscribe();
    const component = Object.create(PosComponent.prototype) as any;
    Object.assign(component, {
      cartService,
      customerService: { selectCustomer: jasmine.createSpy('selectCustomer') },
      toastService: { success: jasmine.createSpy('success') },
      showCheckoutModal: signal(true),
      destroyRef: { onDestroy: () => () => undefined },
    });
    return { component, cartService };
  };

  it('guardado completo: cambia el cliente, conserva ítems, notas, orden y checkout abierto, y avisa', () => {
    const { component, cartService } = harness();
    const before = cartService.getCurrentState();
    expect(before.items.length).toBe(1);

    component.onPaymentCustomerUpdated(edited);

    const after = cartService.getCurrentState();
    expect(after.customer).toEqual(jasmine.objectContaining({ id: 99, phone: '3009998877' }));
    expect(after.items).toBe(before.items);
    expect(after.summary).toEqual(before.summary);
    expect(after.notes).toBe('sin cebolla');
    expect(after.linkedOrderId).toBe(777);
    expect(component.showCheckoutModal()).toBeTrue();
    expect(component.customerService.selectCustomer).toHaveBeenCalledOnceWith(edited);
    expect(component.toastService.success).toHaveBeenCalledOnceWith('Datos del cliente actualizados');
  });

  // Revisión r2 (H6): aviso verde y banner de error a la vez.
  it('guardado parcial: refresca la venta igual, sin aviso de éxito', () => {
    const { component, cartService } = harness();

    component.onPaymentCustomerPartiallyUpdated(edited);

    expect(cartService.getCurrentState().customer?.phone).toBe('3009998877');
    expect(cartService.getCurrentState().items.length).toBe(1);
    expect(component.toastService.success).not.toHaveBeenCalled();
  });
});
