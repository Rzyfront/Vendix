import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Component, Injector, computed, input, output, signal } from '@angular/core';
import { BehaviorSubject, NEVER, Subject, of, throwError } from 'rxjs';
import { Store } from '@ngrx/store';

import { PosOrderConfirmationComponent } from './pos-order-confirmation.component';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PosTicketService } from '../services/pos-ticket.service';
import { RepartosService } from '../../../store-delivery/services/repartos.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { SaleTicketAutoPrintService } from '../services/sale-ticket-auto-print.service';
import {
  DispatchTicketPrintService,
  type PosDispatchPrintContext,
} from '../../dispatch-ticket/services/dispatch-ticket-print.service';
import { DocumentPrintService } from '../../../../../shared/services/print/document-print.service';
import { PrintGatewayClientService } from '../../../../../shared/services/print/print-gateway-client.service';
import type { DispatchTicketPrintChoice } from '../../../../../shared/services/print/dispatch-ticket-autoprint';
import type { DispatchBlock } from '../../orders/utils/dispatch-dishes.util';
import { DispatchNotesService } from '../../dispatch-notes/services/dispatch-notes.service';
import { StoreOrdersService } from '../../orders/services/store-orders.service';
import { KitchenTicketPrintService } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { PosFiscalStatus } from '../services/pos-fiscal.service';
import {
  selectDianConfigStatus,
  selectDianConfigsError,
  selectDianConfigsErrorStatus,
  selectDianConfigsLoading,
} from '../../invoicing/state/selectors/invoicing.selectors';
import { LoyaltyCounterService } from '../../loyalty-counter/loyalty-counter.service';
import * as InvoicingActions from '../../invoicing/state/actions/invoicing.actions';

@Component({ selector: 'app-modal', standalone: true, template: `<ng-content></ng-content><ng-content select="[slot=footer]"></ng-content>` })
class ModalStub {
  readonly isOpen = input(false);
  readonly size = input('md');
  readonly showCloseButton = input(true);
  readonly title = input('');
  readonly subtitle = input('');
  readonly dialog = input(false);
  readonly closed = output<void>();
}

@Component({ selector: 'app-button', standalone: true, template: `<button (click)="clicked.emit()"><ng-content></ng-content></button>` })
class ButtonStub {
  readonly variant = input('primary');
  readonly size = input('md');
  readonly fullWidth = input(false);
  readonly disabled = input(false);
  readonly loading = input(false);
  readonly showTextWhileLoading = input(false);
  readonly title = input('');
  readonly clicked = output<void>();
}

@Component({ selector: 'app-icon', standalone: true, template: `` })
class IconStub {
  readonly name = input('');
  readonly size = input(16);
}

@Component({ selector: 'app-invoicing-not-configured', standalone: true, template: `` })
class InvoicingNotConfiguredStub {
  readonly isOpen = input(false);
  readonly isOpenChange = output<boolean>();
  readonly reason = input('missing');
}

@Component({ selector: 'app-pos-fiscal-status', standalone: true, template: `` })
class PosFiscalStatusStub {
  readonly orderId = input<number | null>(null);
  readonly autoLoad = input(true);
  readonly statusChanged = output<PosFiscalStatus>();
}

@Component({ selector: 'app-dispatch-method-selector-modal', standalone: true, template: `` })
class DispatchMethodSelectorStub {
  readonly isOpen = input(false);
  readonly enabledMethods = input<unknown[]>([]);
  readonly selected = output<unknown>();
  readonly closed = output<void>();
}

@Component({ selector: 'app-courier-name-modal', standalone: true, template: `` })
class CourierNameStub {
  readonly isOpen = input(false);
  readonly orderNumber = input('');
  readonly notice = input('');
  readonly isOpenChange = output<boolean>();
  readonly confirmed = output<string>();
  readonly closed = output<void>();
}

@Component({ selector: 'app-dispatch-blocked-modal', standalone: true, template: `` })
class DispatchBlockedStub {
  readonly block = input<DispatchBlock | null>(null);
  readonly closed = output<void>();
}

@Component({ selector: 'app-generate-dispatch-wizard', standalone: true, template: `` })
class DispatchWizardStub {
  readonly isOpen = input(false);
  readonly order = input<unknown>(null);
  readonly generated = output<number>();
  readonly requestAddress = output<void>();
  readonly closed = output<void>();
}

@Component({ selector: 'app-loyalty-sale-result', standalone: true, template: `` })
class LoyaltyResultStub {
  readonly orderId = input<number | null>(null);
}

@Component({ selector: 'app-shipping-address-modal', standalone: true, template: `` })
class ShippingAddressStub {
  readonly customerId = input<unknown>(null);
  readonly customerName = input<unknown>(null);
  readonly saving = input(false);
  readonly addressId = input<unknown>(null);
  readonly initialAddress = input<unknown>(null);
  readonly close = output<void>();
  readonly submitForm = output<unknown>();
  readonly submitEdit = output<unknown>();
}

describe('PosOrderConfirmationComponent — Auto-print & Fiscal Sync (CP-pos-fe-autoprint-sync)', () => {
  let component: PosOrderConfirmationComponent;
  let fixture: ComponentFixture<PosOrderConfirmationComponent>;

  let mockAuthFacade: any;
  let mockToastService: any;
  let mockTicketService: any;
  let mockLoyalty: { open: jasmine.Spy; saleReady: jasmine.Spy };
  let mockRepartosService: any;
  let mockCurrencyService: any;
  let mockStoreSettingsFacade: any;
  let mockStore: any;
  let mockDispatchTicketPrint: any;
  let mockSaleTicket: { afterCharge: jasmine.Spy; attended: jasmine.Spy; alreadyPrinted: jasmine.Spy; trackTransfer: jasmine.Spy };
  const isRestaurantSignal = signal(false);
  const kitchenModeSignal = signal<'virtual' | 'physical' | 'hybrid'>('virtual');
  let mockKitchenPrint: {
    canPrintTickets: () => boolean;
    isPhysicalKitchen: () => boolean;
    isHybridKitchen: () => boolean;
    printTickets: jasmine.Spy;
  };

  const activeFiscalAreasSignal = signal<string[]>(['invoicing']);
  const storeSettingsSignal = signal<any>({
    invoicing: { pos: { auto_emit: true } },
    receipts: { print_pos_ticket: true },
  });

  beforeEach(async () => {
    storeSettingsSignal.set({
      invoicing: { pos: { auto_emit: true } },
      receipts: { print_pos_ticket: true },
    });
    mockAuthFacade = {
      getCurrentUser: jasmine.createSpy('getCurrentUser').and.returnValue({ first_name: 'Cajero', last_name: 'Test' }),
      printsVatBreakdown: signal(true),
      activeFiscalAreas: activeFiscalAreasSignal,
      hasPermission: jasmine.createSpy('hasPermission').and.returnValue(true),
      fiscalData: signal(null),
      userOrganization: signal(null),
      isRestaurant: isRestaurantSignal,
    };
    isRestaurantSignal.set(false);
    kitchenModeSignal.set('virtual');
    mockKitchenPrint = {
      canPrintTickets: computed(() => kitchenModeSignal() !== 'virtual'),
      isPhysicalKitchen: computed(() => kitchenModeSignal() === 'physical'),
      isHybridKitchen: computed(() => kitchenModeSignal() === 'hybrid'),
      printTickets: jasmine.createSpy('printTickets').and.resolveTo(undefined),
    };

    mockToastService = {
      success: jasmine.createSpy('success'),
      warning: jasmine.createSpy('warning'),
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
    };

    mockLoyalty = {
      open: jasmine.createSpy('open').and.returnValue(false),
      saleReady: jasmine.createSpy('saleReady').and.resolveTo(),
    };
    mockTicketService = {
      shouldAutoPrint: jasmine.createSpy('shouldAutoPrint').and.returnValue(Promise.resolve(false)),
      printTicket: jasmine.createSpy('printTicket').and.returnValue(of(true)),
    };

    mockRepartosService = {
      publishToPool: jasmine.createSpy('publishToPool').and.returnValue(of({ success: true })),
    };

    mockCurrencyService = {
      loadCurrency: jasmine.createSpy('loadCurrency'),
      format: jasmine.createSpy('format').and.callFake((val: number) => `$${val}`),
    };

    mockStoreSettingsFacade = {
      settings: storeSettingsSignal,
      receipts: signal({ print_dispatch_ticket_enabled: false }),
      pos: signal({ auto_print_receipt: true }),
      dispatch: signal(null),
      timezone: signal('America/Bogota'),
    };

    mockStore = {
      select: jasmine.createSpy('select').and.callFake((selector: unknown) =>
        selector === selectDianConfigsError || selector === selectDianConfigsErrorStatus
          ? of(null)
          : of({ configured: true, reason: null }),
      ),
      dispatch: jasmine.createSpy('dispatch'),
    };

    mockSaleTicket = {
      afterCharge: jasmine.createSpy('afterCharge').and.resolveTo(),
      attended: jasmine.createSpy('attended').and.returnValue(false),
      alreadyPrinted: jasmine.createSpy('alreadyPrinted').and.resolveTo(null),
      trackTransfer: jasmine.createSpy('trackTransfer'),
    };

    mockDispatchTicketPrint = {
      hasHeldSale: jasmine.createSpy('hasHeldSale').and.returnValue(false),
      releaseSale: jasmine.createSpy('releaseSale').and.resolveTo(undefined),
      discardSale: jasmine.createSpy('discardSale'),
      printAfterManualReceipt: jasmine.createSpy('printAfterManualReceipt').and.resolveTo(undefined),
      deferUntilInvoice: jasmine.createSpy('deferUntilInvoice'),
      awaitsInvoice: jasmine.createSpy('awaitsInvoice').and.returnValue(false),
      announcesOnDispatch: jasmine.createSpy('announcesOnDispatch').and.returnValue(false),
      checkFormat: jasmine.createSpy('checkFormat').and.resolveTo(undefined),
      printOnDispatch: jasmine.createSpy('printOnDispatch').and.resolveTo(undefined),
      printConfirmed: jasmine.createSpy('printConfirmed').and.resolveTo(undefined),
      dispatchTicketPrinted: jasmine.createSpy('dispatchTicketPrinted').and.returnValue(false),
    };

    await TestBed.configureTestingModule({
      imports: [
        PosOrderConfirmationComponent,
        ModalStub,
        ButtonStub,
        IconStub,
        InvoicingNotConfiguredStub,
        PosFiscalStatusStub,
        DispatchMethodSelectorStub,
        CourierNameStub,
        DispatchWizardStub,
      ],
      providers: [
        { provide: AuthFacade, useValue: mockAuthFacade },
        { provide: ToastService, useValue: mockToastService },
        { provide: SaleTicketAutoPrintService, useValue: mockSaleTicket },
        { provide: PosTicketService, useValue: mockTicketService },
        { provide: LoyaltyCounterService, useValue: mockLoyalty },
        { provide: RepartosService, useValue: mockRepartosService },
        { provide: CurrencyFormatService, useValue: mockCurrencyService },
        { provide: StoreSettingsFacade, useValue: mockStoreSettingsFacade },
        { provide: Store, useValue: mockStore },
        { provide: DispatchTicketPrintService, useValue: mockDispatchTicketPrint },
        { provide: KitchenTicketPrintService, useValue: mockKitchenPrint },
        {
          provide: DispatchNotesService,
          useValue: {
            deliverFromOrder: jasmine
              .createSpy('deliverFromOrder')
              .and.returnValue(of({ id: 9, already_dispatched: false })),
          },
        },
        {
          provide: StoreOrdersService,
          useValue: {
            getOrderById: jasmine.createSpy('getOrderById').and.callFake((id: string) =>
              of({
                id: Number(id),
                customer_id: 55,
                order_items: [
                  { id: 11, product_name: 'Prueba', quantity: 1, unit_price: 1000, final_unit_price: 1000 },
                ],
                addresses_orders_shipping_address_idToaddresses: {
                  address_line1: 'Calle 1 # 2-3',
                  city: 'Bogotá',
                },
              }),
            ),
            createCustomerAddress: jasmine.createSpy('createCustomerAddress').and.returnValue(of({ id: 77 })),
            updateOrderShippingAddress: jasmine.createSpy('updateOrderShippingAddress').and.returnValue(of({ id: 1001 })),
            updateAddress: jasmine.createSpy('updateAddress').and.returnValue(of({})),
          },
        },
      ],
    })
      .overrideComponent(PosOrderConfirmationComponent, {
        set: {
          imports: [ModalStub, ButtonStub, IconStub, InvoicingNotConfiguredStub, PosFiscalStatusStub, DispatchMethodSelectorStub, CourierNameStub, DispatchBlockedStub, DispatchWizardStub, ShippingAddressStub, LoyaltyResultStub],
        },
      })
      .compileComponents();

    fixture = TestBed.createComponent(PosOrderConfirmationComponent);
    component = fixture.componentInstance;
  });

  const sampleOrder = {
    id: 1001,
    order_number: 'ORD-1001',
    state: 'completed',
    payment_status: 'paid',
    payment: { method: 'Efectivo', amount: 50000 },
    grand_total: 50000,
    subtotal: 42016,
    tax_amount: 7984,
    items: [
      { id: 1, name: 'Producto Test', quantity: 1, unit_price: 50000, total_price: 50000, tax_amount: 7984 },
    ],
  };

  // QUI-746: el modal de confirmación se expone como diálogo accesible.
  it('abre el app-modal con dialog activado', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();

    const modal = fixture.debugElement.query(By.directive(ModalStub)).componentInstance as ModalStub;
    expect(modal.dialog()).toBe(true);
  });

  // QUI-833: el botón Email era un mock; se eliminó del modal.
  it('no expone el botón Email', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();

    expect((component as any).emailReceipt).toBeUndefined();
    expect(fixture.nativeElement.querySelector('[title="Enviar por Email"]')).toBeNull();
  });

  // Rafael: el pie de la confirmación ya no lleva «Imprimir sin el cuadro de
  // impresión»; las acciones del pie (Imprimir, Factura, Ver detalle) siguen.
  it('el pie no muestra el aviso de impresión directa y conserva sus acciones', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();

    const footer: HTMLElement = fixture.nativeElement.querySelector('.confirm-footer');
    expect(footer).not.toBeNull();
    expect(footer.querySelector('app-direct-print-notice')).toBeNull();
    expect(footer.textContent).not.toContain('Imprimir sin el cuadro de impresión');
    expect(footer.querySelector('[data-testid="confirm-print"]')).not.toBeNull();
    expect(footer.querySelector('[data-testid="confirm-detail"]')).not.toBeNull();
  });

  it('muestra Despachar para domicilio cobrado aunque no venga isShippingSale', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      ...sampleOrder,
      state: 'processing',
      delivery_type: 'home_delivery',
    });
    fixture.detectChanges();

    expect(component.derivedIsShippingSale()).toBe(true);
    expect(component.derivedModalTitle()).toBe('¡Pedido con Envío!');
    expect(fixture.nativeElement.textContent).toContain('Despachar');
  });

  it('una venta para recoger no dice que va con envío a domicilio', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      ...sampleOrder,
      isShippingSale: true,
      isPickupSale: true,
    });
    fixture.detectChanges();

    expect(component.derivedModalTitle()).toBe('¡Pedido para Recoger!');
    expect(component.derivedModalSubtitle()).toContain('para recoger en la tienda');
    expect(component.derivedModalSubtitle()).not.toContain('domicilio');
    // Lo demás sigue como hoy.
    expect(component.derivedIsShippingSale()).toBe(true);
    expect(component.derivedIsPaid()).toBe(true);
  });

  it('la confirmación muestra el envío; con factura no lo repite', () => {
    const shipping = () => fixture.nativeElement.querySelector('[data-testid="confirm-shipping"]');
    const order = { ...sampleOrder, isShippingSale: true, subtotal: 100000, shipping_cost: '5000', total_amount: 105000 };
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', order);
    fixture.detectChanges();
    expect(shipping()?.textContent).toContain('Envío:');
    expect(component.derivedOrderShipping()).toBe(5000);

    // El subtotal de la factura ya lo trae sumado.
    fixture.componentRef.setInput('orderData', { ...order, invoice: { subtotal_amount: 105000, total_amount: 105000 } });
    fixture.detectChanges();
    expect(shipping()).toBeNull();

    fixture.componentRef.setInput('orderData', { ...order, shipping_cost: 0 });
    fixture.detectChanges();
    expect(shipping()).toBeNull();
  });

  describe('V16: cada descuento se ve una sola vez', () => {
    // Dos camisetas de 119.000 con IVA y cupón del 10 %.
    const coupon = { coupon_id: 3, code: 'DIEZ', discount_applied: 23800 };
    const withCoupon = {
      ...sampleOrder, subtotal: 200000, discount_amount: 20000, tax_amount: 34200,
      grand_total: 214200, applied_coupons: [coupon],
    };
    const rows = (order: object) => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', order);
      fixture.detectChanges();
      return Array.from(
        fixture.nativeElement.querySelectorAll('.confirm-sum-promo, .confirm-sum-discount') as NodeListOf<HTMLElement>,
        (row) => row.textContent?.replace(/\s+/g, ' ').trim(),
      );
    };

    it('el cupón es la única fila de descuento y cuadra con el total', () => {
      expect(rows(withCoupon)).toEqual([jasmine.stringMatching(/^Cupón DIEZ/)] as never);
      expect(component.discountRows()).toEqual({ promotions: [], coupons: [20000], other: 0 });
    });

    it('QUI-1472: con tarifas de IVA distintas, cada promoción dice lo mismo que el carrito', () => {
      const order = {
        ...sampleOrder, subtotal: 60000, discount_amount: 6000, tax_amount: 8550, grand_total: 62550,
        applied_promotions: [
          { promotion_id: 5, name: 'Jabón', discount_amount: 5950 },
          { promotion_id: 6, name: 'Pan', discount_amount: 1000 },
        ],
        cart_discount_rows: { promotions: { 5: 5000, 6: 1000 }, coupon: null },
      };
      expect(rows(order).length).toBe(2);
      expect(component.discountRows()).toEqual({ promotions: [5000, 1000], coupons: [], other: 0 });

      // Si el servidor guardó otro descuento, manda el guardado.
      rows({ ...order, discount_amount: 5500 });
      const saved = component.discountRows();
      expect(saved.promotions[0] + saved.promotions[1]).toBeCloseTo(5500, 2);
    });

    it('sin desglose de IVA el cupón se ve con impuesto, como los productos', () => {
      mockAuthFacade.printsVatBreakdown.set(false);
      expect(rows(withCoupon).length).toBe(1);
      expect(component.discountRows().coupons).toEqual([23800]);
    });

    it('un descuento sin cupón ni promoción conserva su fila', () => {
      expect(rows({ ...withCoupon, applied_coupons: [] })).toEqual([
        jasmine.stringMatching(/^Descuento total:/),
      ] as never);
      expect(component.discountRows().other).toBe(20000);
    });
  });

  it('no muestra Despachar para un borrador de domicilio', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      ...sampleOrder,
      state: 'draft',
      delivery_type: 'home_delivery',
    });
    fixture.detectChanges();

    expect(component.derivedIsShippingSale()).toBe(false);
    expect(fixture.nativeElement.textContent).not.toContain('Despachar');
  });

  // QUI-994 (hallazgo 2 de QA) — Como cajero de una repostería, al cobrar
  // quiero ver en la vista previa del recibo las adiciones de cada línea con
  // su nota, igual que en el carrito y en el recibo impreso.
  it('lista las adiciones de la línea con su nota, como el carrito', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      ...sampleOrder,
      items: [
        {
          product_id: 11799,
          product_name: 'Torta de vainilla por encargo',
          quantity: 1,
          unit_price: 95000,
          total_price: 95000,
          option_ids: [2, 3, 5],
          option_labels: ['Ganache de chocolate', 'Fresas', 'Vela de número'],
          option_notes: [{ option_id: 3, note: 'solo encima, en corona' }],
        },
      ],
    });
    fixture.detectChanges();

    const list = fixture.nativeElement.querySelector(
      '[aria-label="Adiciones de la línea"]',
    ) as HTMLElement | null;
    expect(list).not.toBeNull();
    const lines = Array.from(list!.querySelectorAll('li')).map((li) =>
      (li.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
    expect(lines).toEqual([
      '+ Ganache de chocolate',
      '+ Fresas — solo encima, en corona',
      '+ Vela de número',
    ]);
  });

  it('una línea sin adiciones se ve igual que antes, sin lista de adiciones', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Producto Test');
    expect(
      fixture.nativeElement.querySelector('[aria-label="Adiciones de la línea"]'),
    ).toBeNull();
  });

  it('si Vendix Print ya avisó cómo quedó el envío, no sale un segundo aviso', () => {
    const ENVIADO = 'Ticket enviado a impresión';
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    mockToastService.success.calls.reset();

    mockTicketService.printTicket.and.callFake((_t: unknown, options: { onAnnounced(): void }) => {
      options.onAnnounced();
      return of(true);
    });
    component.printReceipt();
    expect(mockToastService.success).not.toHaveBeenCalledWith(ENVIADO);

    mockTicketService.printTicket.and.returnValue(of(true));
    component.printReceipt();
    expect(mockToastService.success).toHaveBeenCalledWith(ENVIADO);
  });

  it('1. Venta sin FE dispara auto-impresion inmediata', async () => {
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(true));
    activeFiscalAreasSignal.set([]); // Tienda sin invoicing
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(false);
    expect(mockTicketService.printTicket).toHaveBeenCalled();
    expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('automatic');
  });

  it('2. Venta con FE encola auto-impresion esperando a la DIAN', async () => {
    // El ticket provisional puede tener auto-print OFF aunque la FE final sí
    // lo tenga; la espera fiscal no debe depender de ese preflight.
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(false));
    activeFiscalAreasSignal.set(['invoicing']);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(true);
    await (component as any).maybeAutoPrint();
    expect(component.awaitingFiscalPrint()).toBe(true);
    expect(mockTicketService.printTicket).not.toHaveBeenCalled();
    expect(mockTicketService.shouldAutoPrint).not.toHaveBeenCalled();
  });

  it('QUI-1492: apagada, imprime sin preguntar por la tarjeta; encendida, espera los sellos y luego imprime', async () => {
    mockTicketService.shouldAutoPrint.and.resolveTo(true);
    activeFiscalAreasSignal.set([]);
    const sell = async (id: number) => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', { ...sampleOrder, id, customer: { id: 5, first_name: 'Ana' } });
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve));
    };
    await sell(1001);
    expect(mockLoyalty.saleReady).not.toHaveBeenCalled();
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);

    mockLoyalty.open.and.returnValue(true);
    let ready = (): void => undefined;
    mockLoyalty.saleReady.and.returnValue(new Promise<void>((resolve) => (ready = () => resolve())));
    component.printing.set(false);
    await sell(1002);
    expect(mockLoyalty.saleReady).toHaveBeenCalledOnceWith(1002);
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    ready();
    await new Promise((resolve) => setTimeout(resolve));
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(2);
  });

  it('3. Venta con FE que recibe "issued" imprime Factura Electronica y notifica exito', async () => {
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(true));
    activeFiscalAreasSignal.set(['invoicing']);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(true);

    const fiscalIssued: PosFiscalStatus = {
      order_id: 1001,
      state: 'issued',
      message: 'Documento aceptado por la DIAN.',
      invoice_id: 501,
      invoice_number: 'FE-101',
      invoice_status: 'accepted',
      cufe: 'cufe1234567890',
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
    };

    component.onFiscalStatus(fiscalIssued);
    component.onFiscalStatus(fiscalIssued); // polling/callback duplicado
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(false);
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('automatic');
    expect(mockToastService.success).toHaveBeenCalledWith('Factura FE-101 aceptada por la DIAN');
  });

  it('4. Venta con FE que falla ("failed") emite ticket de contingencia y notifica al cajero', async () => {
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(true));
    activeFiscalAreasSignal.set(['invoicing']);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(true);

    const fiscalFailed: PosFiscalStatus = {
      order_id: 1001,
      state: 'failed',
      message: 'NIT invalido o prevalidacion fallida',
      invoice_id: null,
      invoice_number: null,
      invoice_status: 'rejected',
      cufe: null,
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
    };

    component.onFiscalStatus(fiscalFailed);
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(false);
    expect(mockTicketService.printTicket).toHaveBeenCalled();
    expect(component.fiscalFallbackNotice()).toContain('No se pudo emitir la factura electrónica');
    expect(mockToastService.warning).toHaveBeenCalled();
  });

  // Zoneless: sin zone.js/testing, `fakeAsync` no existe en este arnés.
  // Se usa `jasmine.clock()` para controlar el timer de 10s.
  it('5. Venta con FE cuyo timer de 10s expira emite ticket de contingencia por timeout', async () => {
    jasmine.clock().install();
    try {
      activeFiscalAreasSignal.set(['invoicing']);
      mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(true));
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', sampleOrder);
      fixture.detectChanges();
      await Promise.resolve();
      fixture.detectChanges();

      expect(component.awaitingFiscalPrint()).toBe(true);
      expect(mockTicketService.printTicket).not.toHaveBeenCalled();

      jasmine.clock().tick(10000);
      await Promise.resolve();
      fixture.detectChanges();

      expect(component.awaitingFiscalPrint()).toBe(false);
      expect(mockTicketService.printTicket).toHaveBeenCalled();
      expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('automatic');
      expect(component.fiscalFallbackNotice()).toContain('La DIAN tardó más de lo esperado en responder');
      expect(mockToastService.warning).toHaveBeenCalled();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('7. Venta con FE en contingencia imprime documento y avisa sin afirmar aceptación DIAN', async () => {
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(true));
    activeFiscalAreasSignal.set(['invoicing']);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(true);

    const fiscalContingency: PosFiscalStatus = {
      order_id: 1001,
      state: 'contingency',
      message: 'La DIAN no estaba disponible: el documento se expidió bajo contingencia y se transmitirá automáticamente.',
      invoice_id: 502,
      invoice_number: 'FE-102',
      invoice_status: 'contingency',
      cufe: null,
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
    };

    component.onFiscalStatus(fiscalContingency);
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(false);
    expect(mockTicketService.printTicket).toHaveBeenCalled();
    expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('automatic');
    expect(mockToastService.warning).toHaveBeenCalledWith(fiscalContingency.message);
    // `printReceipt` avisa 'Ticket enviado a impresión' en toda ruta: lo que
    // no debe aparecer es un éxito de aceptación DIAN.
    const successMsgs: string[] = mockToastService.success.calls
      .allArgs()
      .map((args: unknown[]) => String(args[0]));
    expect(successMsgs.some((m) => m.includes('aceptada por la DIAN'))).toBe(false);
  });

  it('QUI-1528: una venta que un cupón deja en $0 imprime su ticket POS aunque no lleve factura', async () => {
    activeFiscalAreasSignal.set(['invoicing']);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      ...sampleOrder,
      payment: { method: 'Efectivo', amount: 0 },
      grand_total: 0,
      subtotal: 12000,
      discount_amount: 12000,
      tax_amount: 0,
      items: [{ id: 1, name: 'Salchipapa', quantity: 1, unit_price: 12000, total_price: 12000, tax_amount: 0 }],
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component.awaitingFiscalPrint()).toBe(true);

    component.onFiscalStatus({
      order_id: 1001,
      state: 'not_applicable',
      reason: 'nothing_to_invoice',
      message: 'Esta venta no tiene valor a facturar.',
      invoice_id: null,
      invoice_number: null,
      invoice_status: null,
      cufe: null,
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
    });
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(false);
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    const [ticket, options] = mockTicketService.printTicket.calls.mostRecent().args;
    expect(options.trigger).toBe('automatic');
    expect(ticket).toEqual(jasmine.objectContaining({ orderId: 1001, discount: 12000, total: 0 }));
    expect(component.fiscalFallbackNotice()).toBeNull();
    expect(mockToastService.warning).not.toHaveBeenCalled();

    component.printReceipt();
    expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('explicit');
  });

  it('settings legacy ON no auto-imprimen cuando el gate central está OFF', async () => {
    activeFiscalAreasSignal.set([]);
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(false));
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(mockTicketService.shouldAutoPrint).toHaveBeenCalledWith(1001);
    expect(mockTicketService.printTicket).not.toHaveBeenCalled();
  });

  it('FE auto-emit OFF vuelve al gate del ticket y no produce éxito falso', async () => {
    activeFiscalAreasSignal.set(['invoicing']);
    storeSettingsSignal.set({ invoicing: { pos: { auto_emit: false } }, receipts: { print_pos_ticket: true } });
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(false));
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    expect(component.awaitingFiscalPrint()).toBe(false);
    expect(mockTicketService.shouldAutoPrint).toHaveBeenCalledWith(1001);
    expect(mockTicketService.printTicket).not.toHaveBeenCalled();
    expect(mockToastService.success).not.toHaveBeenCalledWith('Ticket enviado a impresión');
  });

  it('si el gate se apaga mientras espera FE, manda trigger automatic y no muestra falso éxito/error', async () => {
    activeFiscalAreasSignal.set(['invoicing']);
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(true));
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(component.awaitingFiscalPrint()).toBe(true);

    // Simula que el gate final central ya observó el opt-out mientras la venta
    // esperaba a la respuesta fiscal.
    mockTicketService.printTicket.and.returnValue(of(false));
    component.onFiscalStatus({
      order_id: 1001,
      state: 'failed',
      message: 'Emisión no disponible',
      invoice_id: null,
      invoice_number: null,
      invoice_status: 'rejected',
      cufe: null,
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
    });
    await fixture.whenStable();

    expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('automatic');
    const toastMessages = mockToastService.success.calls.allArgs()
      .concat(mockToastService.error.calls.allArgs())
      .map((args: unknown[]) => String(args[0]));
    expect(toastMessages).not.toContain('Ticket enviado a impresión');
    expect(toastMessages).not.toContain('Error al imprimir ticket');
  });

  it('descarta un preflight de auto-print resuelto después de cerrar el modal', async () => {
    activeFiscalAreasSignal.set([]);
    let resolveGate!: (allowed: boolean) => void;
    mockTicketService.shouldAutoPrint.and.returnValue(
      new Promise<boolean>((resolve) => { resolveGate = resolve; }),
    );
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();

    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    resolveGate(true);
    await fixture.whenStable();
    await Promise.resolve();

    expect(mockTicketService.printTicket).not.toHaveBeenCalled();
  });

  it('un preflight pendiente de una orden no bloquea la nueva orden del modal', async () => {
    activeFiscalAreasSignal.set([]);
    let resolveOldOrder!: (allowed: boolean) => void;
    mockTicketService.shouldAutoPrint.and.callFake((documentId: number) =>
      documentId === 1001
        ? new Promise<boolean>((resolve) => { resolveOldOrder = resolve; })
        : Promise.resolve(true),
    );
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    expect(mockTicketService.shouldAutoPrint).toHaveBeenCalledWith(1001);

    const nextOrder = { ...sampleOrder, id: 1002, order_number: 'ORD-1002' };
    fixture.componentRef.setInput('orderData', nextOrder);
    fixture.detectChanges();
    await fixture.whenStable();
    await Promise.resolve();

    expect(mockTicketService.shouldAutoPrint).toHaveBeenCalledWith(1002);
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    expect(mockTicketService.printTicket.calls.mostRecent().args[0].orderId).toBe(1002);

    resolveOldOrder(true);
    await fixture.whenStable();
    await Promise.resolve();
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
  });

  it('imprimir manualmente conserva trigger explicit aunque el gate automático esté OFF', async () => {
    activeFiscalAreasSignal.set([]);
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(false));
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();

    component.printReceipt();

    expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('explicit');
  });

  /**
   * T8 (demo 11-nov) — venta de $25.000 pagada con un billete de $30.000:
   * el tiquete decía «Efectivo recibido: $25.000 · Cambio: $5.000».
   */
  describe('T8 — efectivo recibido en el cobro escalar', () => {
    const cashOrder = {
      ...sampleOrder,
      grand_total: 25000,
      payment: { method: 'Efectivo', amount: 25000, change: 5000 },
    };

    beforeEach(() => {
      activeFiscalAreasSignal.set([]);
      mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(false));
    });

    it('la confirmación muestra lo recibido (cobrado + vuelto)', async () => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', cashOrder);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(component.scalarCashReceived).toBe(30000);
      const text: string = fixture.nativeElement.textContent;
      expect(text).toContain('Efectivo recibido:');
      expect(text).toContain('$30000');
      expect(text).toContain('Vuelto:');
      expect(text).toContain('$5000');
    });

    it('el tiquete impreso lleva el efectivo recibido, no el cobrado', async () => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', cashOrder);
      fixture.detectChanges();
      await fixture.whenStable();

      component.printReceipt();

      const ticket = mockTicketService.printTicket.calls.mostRecent().args[0];
      expect(ticket.cashReceived).toBe(30000);
      expect(ticket.change).toBe(5000);
    });

    it('sin vuelto, lo recibido es lo cobrado y no se agrega la fila', async () => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', sampleOrder);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();

      expect(component.scalarCashReceived).toBe(50000);
      expect(fixture.nativeElement.textContent).not.toContain('Efectivo recibido:');

      component.printReceipt();
      expect(mockTicketService.printTicket.calls.mostRecent().args[0].cashReceived).toBe(50000);
    });
  });

  describe('QUI-1436: los renglones visibles suman el total', () => {
    const open = (order: object) => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', order);
      fixture.detectChanges();
    };
    const money = (el: Element | null | undefined) => Number(el?.textContent?.replace('$', '') ?? NaN);
    /** Renglones de `.confirm-summary` antes y después del total, por etiqueta. */
    const summary = () => {
      const before: Record<string, number> = {};
      const after: Record<string, number> = {};
      let total = NaN;
      for (const row of Array.from(
        fixture.nativeElement.querySelectorAll('.confirm-summary > div') as NodeListOf<HTMLElement>,
      )) {
        const amount = money(row.lastElementChild);
        if (row.classList.contains('confirm-grand')) total = amount;
        else (Number.isNaN(total) ? before : after)[row.firstElementChild!.textContent!.trim()] = amount;
      }
      return { before, total, after, sum: Object.values(before).reduce((a, b) => a + b, 0) };
    };
    // POS-2026-0693: $17.900 de productos y $2.000 de propina.
    const sale = { ...sampleOrder, subtotal: 16000, tax_amount: 1900, grand_total: '19900', tip_amount: 2000 };

    it('con propina', () => {
      open(sale);
      const { before, total, sum } = summary();
      expect(before).toEqual({ 'Subtotal:': 16000, 'Impuesto:': 1900, 'Propina:': 2000 });
      expect(total).toBe(19900);
      expect(sum).toBe(total);
    });

    it('sin propina no aparece ningún renglón nuevo', () => {
      open({ ...sale, tip_amount: 0, grand_total: '17900' });
      const { before, after, sum, total } = summary();
      expect(before).toEqual({ 'Subtotal:': 16000, 'Impuesto:': 1900 });
      expect(after).toEqual({});
      expect(sum).toBe(total);
    });

    it('con descuento, impuesto, envío y propina', () => {
      open({ ...sale, discount_amount: 1000, shipping_cost: '7000', grand_total: '25900' });
      const { before, total, sum } = summary();
      expect(Object.keys(before)).toEqual(['Subtotal:', 'Descuento total:', 'Impuesto:', 'Envío:', 'Propina:']);
      expect(before['Descuento total:']).toBe(-1000);
      expect(sum).toBe(total);
    });

    it('la tienda que no desglosa el impuesto también ve la propina', () => {
      mockAuthFacade.printsVatBreakdown.set(false);
      open(sale);
      expect(summary().before).toEqual({ 'Propina:': 2000 });
    });

    it('varios medios de pago: la propina se ve y los pagos suman el total', () => {
      open({
        ...sale,
        payments: [
          { payment_method: 'Efectivo', amount: 10000 },
          { payment_method: 'Datáfono', amount: 9900 },
        ],
      });
      expect(summary().before['Propina:']).toBe(2000);
      expect(component.multiPaymentTotalPaid).toBe(summary().total);
    });

    // POS-2026-0694: $60.000 + $7.000 de envío, con abono de $62.000.
    const credit = {
      ...sampleOrder, state: undefined, payment: undefined, payment_status: 'pending', isShippingSale: true,
      subtotal: 60000, tax_amount: 0, shipping_cost: '7000', grand_total: '67000',
      total_paid: '62000', remaining_balance: '5000',
    };

    it('a crédito con envío y abono: muestra lo abonado y lo pendiente, sin «Cobrar saldo»', () => {
      open(credit);
      const { before, total, after, sum } = summary();
      expect(before).toEqual({ 'Subtotal:': 60000, 'Impuesto:': 0, 'Envío:': 7000 });
      expect(sum).toBe(total);
      expect(after).toEqual({ 'Abono:': 62000, 'Saldo pendiente:': 5000 });
      expect(fixture.nativeElement.textContent).not.toContain('Cobrar saldo');
    });

    it('a crédito con intereses: total + intereses − abono = pendiente', () => {
      open({ ...credit, total_paid: '17000', remaining_balance: '55000', total_with_interest: 72000 });
      expect(summary().after).toEqual({ 'Intereses:': 5000, 'Abono:': 17000, 'Saldo pendiente:': 55000 });
    });

    it('contra entrega, borrador y venta pagada no muestran saldo de crédito', () => {
      open({ ...credit, total_paid: '0', remaining_balance: '67000', payment: { method: 'Contra entrega', amount: 67000 } });
      expect(summary().after).toEqual({});
      open({ ...credit, isCreateOrder: true });
      expect(summary().after).toEqual({});
      open(sale);
      expect(summary().after).toEqual({});
    });
  });

  describe('S7 — orden abonada', () => {
    const partialOrder = {
      ...sampleOrder,
      grand_total: 100000,
      is_partial: true,
      amount_paid: 40000,
      remaining_balance: 60000,
      payment: { method: 'Efectivo', amount: 40000, change: 0 },
    };

    beforeEach(() => {
      activeFiscalAreasSignal.set([]);
      mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(false));
    });

    const open = async (order: unknown) => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', order);
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    it('shows Total / Abono / Saldo pendiente and the «Cobrar saldo» action', async () => {
      await open(partialOrder);
      const text: string = fixture.nativeElement.textContent;
      expect(text).toContain('Total:');
      expect(text).toContain('Abono:');
      expect(text).toContain('$40000');
      expect(text).toContain('Saldo pendiente:');
      expect(text).toContain('$60000');
      expect(text).toContain('Cobrar saldo');
    });

    it('«Cobrar saldo» emits the order id and the balance for the pay-existing-order path', async () => {
      await open(partialOrder);
      const emitted: Array<{ orderId: string; balance: number }> = [];
      component.collectBalance.subscribe((e) => emitted.push(e));
      component.onCollectBalance();
      expect(emitted.length).toBe(1);
      expect(emitted[0].balance).toBe(60000);
      expect(emitted[0].orderId).toBe(String(sampleOrder.id));
    });

    it('the printed ticket carries isPartial, amountPaid and balanceDue', async () => {
      await open(partialOrder);
      component.printReceipt();
      const ticket = mockTicketService.printTicket.calls.mostRecent().args[0];
      expect(ticket.isPartial).toBeTrue();
      expect(ticket.amountPaid).toBe(40000);
      expect(ticket.balanceDue).toBe(60000);
    });

    it('a fully paid order shows no Abono/Saldo and its ticket has no paid fields', async () => {
      await open(sampleOrder);
      const text: string = fixture.nativeElement.textContent;
      expect(text).not.toContain('Saldo pendiente:');
      expect(text).not.toContain('Cobrar saldo');
      component.printReceipt();
      const ticket = mockTicketService.printTicket.calls.mostRecent().args[0];
      expect('isPartial' in ticket).toBeFalse();
    });
  });

  it('R6.1: una FE emitida a mano se imprime siempre (explicit), sin consultar el gate automático', async () => {
    activeFiscalAreasSignal.set([]);
    // Impresión automática apagada (default R5): no debe importar.
    mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(false));
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();
    mockTicketService.shouldAutoPrint.calls.reset();
    mockTicketService.printTicket.calls.reset();

    (component as any).awaitingManualEmit = true;
    component.onFiscalStatus({
      order_id: 1001,
      state: 'issued',
      message: 'Emitida manualmente',
      invoice_id: 501,
      invoice_number: 'FE-101',
      invoice_status: 'accepted',
      cufe: 'cufe',
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
    });
    await fixture.whenStable();

    expect(mockTicketService.shouldAutoPrint).not.toHaveBeenCalled();
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    const [ticket, options] = mockTicketService.printTicket.calls.mostRecent().args;
    expect(options.trigger).toBe('explicit');
    expect(ticket.electronicInvoice).toEqual(jasmine.objectContaining({ number: 'FE-101' }));

    // Un sondeo posterior con el mismo `issued` no la reimprime.
    (component as any).awaitingManualEmit = true;
    component.onFiscalStatus({
      order_id: 1001, state: 'issued', message: '', invoice_id: 501, invoice_number: 'FE-101',
      invoice_status: 'accepted', cufe: 'cufe', pdf_url: null, blockers: [], retry: null,
      contingency_deadline: null, invoice_data_token: null,
    });
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
  });

  it('6. startNewSale() limpia timers y resetea awaitingFiscalPrint', async () => {
    jasmine.clock().install();
    try {
      activeFiscalAreasSignal.set(['invoicing']);
      mockTicketService.shouldAutoPrint.and.returnValue(Promise.resolve(true));
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', sampleOrder);
      fixture.detectChanges();
      await Promise.resolve();
      fixture.detectChanges();

      expect(component.awaitingFiscalPrint()).toBe(true);

      component.startNewSale();

      expect(component.awaitingFiscalPrint()).toBe(false);
      expect(component.fiscalFallbackNotice()).toBeNull();

      jasmine.clock().tick(10000);
      // El timeout cancelado no debe disparar printTicket
      expect(mockTicketService.printTicket).not.toHaveBeenCalled();
      // El ticket no se pierde: lo saca el servicio que sigue vivo, una sola vez.
      component.onModalClosed();
      expect(mockSaleTicket.afterCharge).toHaveBeenCalledOnceWith('1001', { dispatch: false, invoicesNow: true });
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('cerrar o salir mientras se espera la factura entrega el ticket; si ya salió, no', async () => {
    const open = async (id: number) => {
      fixture.componentRef.setInput('orderData', { ...sampleOrder, id });
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      await fixture.whenStable();
    };
    activeFiscalAreasSignal.set(['invoicing']);
    mockTicketService.shouldAutoPrint.and.resolveTo(true);
    await open(1001);
    expect(component.awaitingFiscalPrint()).toBe(true);
    component.onModalClosed();
    expect(mockSaleTicket.afterCharge).toHaveBeenCalledOnceWith('1001', { dispatch: false, invoicesNow: true });

    // Una orden adoptada a domicilio factura al entregar: no se espera esa factura.
    fixture.componentRef.setInput('orderData', { ...sampleOrder, id: 1004, invoices_now: false });
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    component.onModalClosed();
    expect(mockSaleTicket.afterCharge.calls.mostRecent().args).toEqual(['1004', { dispatch: false, invoicesNow: false }]);

    await open(1003);
    expect(component.awaitingFiscalPrint()).toBe(true);
    component.goToOrderDetail();
    expect(component.awaitingFiscalPrint()).toBe(false);

    await open(1002);
    expect(component.awaitingFiscalPrint()).toBe(true);
    fixture.destroy();
    expect(mockSaleTicket.afterCharge.calls.allArgs().map((args) => args[0])).toEqual(['1001', '1004', '1003', '1002']);
  });

  it('si el ticket del intento sin respuesta ya salió, la confirmación del reintento no lo repite', async () => {
    const open = async (id: number, printed: { dispatched: boolean } | null) => {
      mockSaleTicket.alreadyPrinted.and.resolveTo(printed);
      fixture.componentRef.setInput('orderData', { ...sampleOrder, id });
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      await fixture.whenStable();
    };
    activeFiscalAreasSignal.set([]);
    mockTicketService.shouldAutoPrint.and.resolveTo(true);
    mockSaleTicket.attended.and.returnValue(true);
    await open(1001, { dispatched: true });
    expect(mockTicketService.printTicket).not.toHaveBeenCalled();
    expect(mockDispatchTicketPrint.discardSale).toHaveBeenCalledOnceWith('1001');

    await open(1002, { dispatched: false });
    expect(mockTicketService.printTicket).not.toHaveBeenCalled();
    expect(mockDispatchTicketPrint.discardSale).toHaveBeenCalledTimes(1);

    // Un pago nuevo de esa orden sí saca su ticket.
    await open(1003, null);
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
  });

  it('cerrar con el ticket ya impreso no lo pide otra vez', async () => {
    activeFiscalAreasSignal.set([]);
    mockTicketService.shouldAutoPrint.and.resolveTo(true);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', sampleOrder);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    component.onModalClosed();
    expect(mockSaleTicket.afterCharge).not.toHaveBeenCalled();
  });

  /**
   * A.3 (CP-facturacion-impuesto-incluido-redondeo) — la confirmación enseña
   * el desglose que la factura persiste, no uno derivado en floats.
   *
   * $3.000 con INC 8 %: base 2777.78 + cuota 222.22 = 3000.00 (mismos
   * esperados que el motor A.1/A.2). El ítem DEL SNAPSHOT (`invoice_items`)
   * y la Σ de `invoice_taxes` coinciden al centavo, y ningún camino deriva
   * `total − unit × qty` (F-016/F-048: eso daba 222.2199).
   */
  it('A.3. paridad ítem vs invoice_taxes para $3.000/8 % sin fallback float', () => {
    activeFiscalAreasSignal.set([]);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      id: 2001,
      order_number: 'ORD-2001',
      state: 'completed',
      payment_status: 'paid',
      grand_total: 3000,
      subtotal: 2777.78,
      tax_amount: 222.22,
      invoice_items: [
        {
          id: 1,
          product_name: 'Producto INC 8 %',
          quantity: 1,
          unit_price: 3000,
          total_price: 3000,
          tax_amount: 222.22,
        },
      ],
      invoice_taxes: [
        { tax_name: 'INC', tax_rate: 8, taxable_amount: 2777.78, tax_amount: 222.22 },
      ],
    });
    fixture.detectChanges();

    const items = component.derivedOrderItems();
    expect(items.length).toBe(1);
    expect(items[0].tax).toBe(222.22);
    expect(items[0].totalPrice).toBe(3000);
    // El impuesto aceptado es la Σ del snapshot, idéntica al ítem.
    expect(component.derivedOrderTax()).toBe(222.22);
    expect(component.derivedOrderTax()).toBe(items[0].tax);
    expect(component.derivedOrderSubtotal()).toBe(2777.78);
    expect(component.derivedOrderTotal()).toBe(3000);
  });

  it('A.3. sin impuesto declarado el desglose es 0, nunca una resta float', () => {
    activeFiscalAreasSignal.set([]);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      id: 2002,
      order_number: 'ORD-2002',
      state: 'completed',
      payment_status: 'paid',
      grand_total: 3000,
      subtotal: 3000,
      items: [
        // Sin `tax_amount`: el viejo fallback rendía
        // `3000 − 2777.78 × 1 = 222.22000000000014` — un impuesto fantasma
        // con polvo binario que la factura jamás persistiría. Ahora es 0.
        { id: 2, name: 'Base sin impuesto declarado', quantity: 1, unit_price: 2777.78, total_price: 3000 },
      ],
    });
    fixture.detectChanges();

    expect(component.derivedOrderItems()[0].tax).toBe(0);
    expect(component.derivedOrderTax()).toBe(0);
  });

  it('QUI-1080 — la línea pesada en g con precio por kg muestra «300 g x $25.000/kg»', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      id: 3003,
      order_number: 'ORD-3003',
      state: 'completed',
      payment_status: 'paid',
      grand_total: 13500,
      subtotal: 13500,
      items: [
        // Lo que arma el POS al cobrar desde el carrito (`pos.component`).
        {
          id: 1,
          product_name: 'Carne de res',
          quantity: 300,
          unit_price: 25000,
          total_price: 7500,
          sale_unit_code: 'g',
          sale_quantity: 300,
          price_unit_code: 'kg',
        },
        { id: 2, product_name: 'Gaseosa', quantity: 2, unit_price: 3000, total_price: 6000 },
      ],
    });
    fixture.detectChanges();

    const [carne, gaseosa] = component.derivedOrderItems();
    expect(carne.saleUnitCode).toBe('g');
    expect(carne.saleQuantity).toBe(300);
    expect(carne.priceUnitCode).toBe('kg');
    // El cobro no cambia: precio, cantidad y total son los mismos.
    expect(carne.quantity).toBe(300);
    expect(carne.unitPrice).toBe(25000);
    expect(carne.totalPrice).toBe(7500);

    const details = Array.from(
      fixture.nativeElement.querySelectorAll('.confirm-item-detail') as NodeListOf<HTMLElement>,
    ).map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
    expect(details[0]).toContain('300 g x');
    expect(details[0]).toContain('/kg');
    expect(details[0]).not.toContain('/g');
    // Producto por unidad: igual que antes.
    expect(gaseosa.saleUnitCode ?? null).toBeNull();
    expect(details[1]).toMatch(/^2x /);
    expect(details[1]).not.toContain('/');
  });

  it('QUI-1080 — línea en metros muestra «3 m x $5.000/m»; sin price_unit_code no hay sufijo', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      id: 3004,
      order_number: 'ORD-3004',
      state: 'completed',
      payment_status: 'paid',
      grand_total: 22500,
      subtotal: 22500,
      items: [
        {
          id: 1,
          product_name: 'Cable',
          quantity: 3000,
          unit_price: 5000,
          total_price: 15000,
          sale_unit_code: 'm',
          sale_quantity: 3,
          price_unit_code: 'm',
        },
        // Línea con unidad de venta pero sin unidad de precio explícita.
        {
          id: 2,
          product_name: 'Carne de res',
          quantity: 300,
          unit_price: 25000,
          total_price: 7500,
          sale_unit_code: 'g',
          sale_quantity: 300,
        },
      ],
    });
    fixture.detectChanges();

    const [cable, carne] = component.derivedOrderItems();
    expect(cable.priceUnitCode).toBe('m');
    expect(carne.priceUnitCode).toBeNull();

    const details = Array.from(
      fixture.nativeElement.querySelectorAll('.confirm-item-detail') as NodeListOf<HTMLElement>,
    ).map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
    expect(details[0]).toContain('3 m x');
    expect(details[0]).toMatch(/3 m x \$5\.?000\/m$/);
    expect(details[1]).toContain('300 g x');
    expect(details[1]).not.toContain('/');
  });

  it('QUI-1080 r3 (28A) — 2 docenas se ven «2 docena x», con el total de sus 24 piezas', () => {
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('orderData', {
      id: 3005,
      order_number: 'ORD-3005',
      state: 'completed',
      payment_status: 'paid',
      grand_total: 12000,
      subtotal: 12000,
      items: [
        // Lo que arma el POS al cobrar desde el carrito: piezas + docena anotada.
        {
          id: 1,
          product_name: 'Huevos',
          quantity: 24,
          unit_price: 500,
          total_price: 12000,
          sale_unit_code: 'docena',
          sale_quantity: 2,
          price_unit_code: 'und',
        },
      ],
    });
    fixture.detectChanges();

    const [huevos] = component.derivedOrderItems();
    expect(huevos.saleUnitCode).toBe('docena');
    expect(huevos.saleQuantity).toBe(2);
    // El cobro no cambia: 24 piezas a $500 = $12.000.
    expect(huevos.quantity).toBe(24);
    expect(huevos.totalPrice).toBe(12000);

    const details = Array.from(
      fixture.nativeElement.querySelectorAll('.confirm-item-detail') as NodeListOf<HTMLElement>,
    ).map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim());
    expect(details[0]).toContain('2 docena x');
    expect(details[0]).not.toMatch(/^24/);
  });

  it('QUI-844 — Despachar con todo habilitado abre el selector', () => {
    component.orderId = '1001';
    fixture.detectChanges();
    expect(component.enabledDispatchMethods()).toEqual(['with-note', 'direct', 'to-dispatch']);
    component.dispatchOrder();
    expect(component.showDispatchSelector()).toBeTrue();
    expect(mockRepartosService.publishToPool).not.toHaveBeenCalled();
  });

  it('QUI-844 — Despachar con una sola vía activa la ejecuta sin modal', () => {
    // Un tiquete por cada remisión que confirmó el envío.
    const sent = [{ id: 7, order_id: 1001 }, { id: 8, order_id: 1001 }];
    mockRepartosService.publishToPool.and.returnValue(of({ confirmed_dispatch_notes: sent }));
    mockStoreSettingsFacade.dispatch = signal({
      enable_dispatch_with_remision: false,
      enable_dispatch_direct_delivery: false,
      enable_dispatch_to_pool: true,
    });
    component.orderId = '1001';
    fixture.detectChanges();
    component.dispatchOrder();
    expect(component.showDispatchSelector()).toBeFalse();
    expect(mockRepartosService.publishToPool).toHaveBeenCalledWith(1001);
    expect(mockDispatchTicketPrint.printConfirmed).toHaveBeenCalledOnceWith(sent);
  });

  it('QUI-844 — Elegir remisión abre el wizard y Entrega pide domiciliario', () => {
    component.orderId = '1001';
    fixture.detectChanges();
    component.onDispatchMethodSelected('with-note');
    expect(component.showDispatchModal()).toBeTrue();
    component.onDispatchMethodSelected('direct');
    expect(component.showCourierNameModal()).toBeTrue();
  });

  it('sin permiso de entregar, «Entrega completa» predeterminada no se ejecuta: pregunta entre las demás', () => {
    mockAuthFacade.hasPermission.and.callFake(
      (permission: string) => permission !== 'store:dispatch_notes:deliver',
    );
    mockStoreSettingsFacade.dispatch = signal({ default_method: 'direct' });
    component.orderId = '1001';
    fixture.detectChanges();
    component.dispatchOrder();
    expect(component.showCourierNameModal()).toBeFalse();
    expect(component.showDispatchSelector()).toBeTrue();
    expect(component.enabledDispatchMethods()).toEqual(['with-note', 'to-dispatch']);
  });

  it('QUI-844 — al despachar se oculta el ticket y al cancelar vuelve', () => {
    component.orderId = '1001';
    fixture.detectChanges();
    expect(component.isDispatchFlowOpen()).toBeFalse();
    component.dispatchOrder();
    expect(component.isDispatchFlowOpen()).toBeTrue();
    const closedSpy = jasmine.createSpy('closed');
    const sub = component.closed.subscribe(closedSpy);
    component.onModalClosed();
    expect(closedSpy).not.toHaveBeenCalled();
    component.showDispatchSelector.set(false);
    component.onModalClosed();
    expect(closedSpy).toHaveBeenCalledTimes(1);
    sub.unsubscribe();
  });

  it('QUI-844 — mientras se ejecuta la vía directa el ticket sigue oculto', () => {
    component.orderId = '1001';
    fixture.detectChanges();
    expect(component.isDispatchFlowOpen()).toBeFalse();
    component.dispatching.set(true);
    expect(component.isDispatchFlowOpen()).toBeTrue();
    component.dispatching.set(false);
    expect(component.isDispatchFlowOpen()).toBeFalse();
  });

  it('QUI-844 — remisión carga la orden completa con relaciones para el wizard', () => {
    component.orderId = '1001';
    fixture.detectChanges();
    component.onDispatchMethodSelected('with-note');
    expect(component.fullDispatchOrder()?.id).toBe(1001);
    expect(component.fullDispatchOrder()?.order_items?.length).toBe(1);
    expect(
      component.fullDispatchOrder()?.addresses_orders_shipping_address_idToaddresses?.address_line1,
    ).toBe('Calle 1 # 2-3');
    expect(component.showDispatchModal()).toBeTrue();
  });

  it('QUI-844 — agregar dirección la asigna y refresca el wizard', () => {
    component.orderId = '1001';
    fixture.detectChanges();
    component.onDispatchMethodSelected('with-note');
    component.onDispatchNeedsAddress();
    expect(component.showShippingAddressModal()).toBeTrue();
    component.onDispatchAddressSubmit({ address_line1: 'Calle 9' } as any);
    expect(component.showShippingAddressModal()).toBeFalse();
    expect(component.fullDispatchOrder()?.id).toBe(1001);
  });

  describe('guardar con saldo no imprime el ticket de venta', () => {
    const shipping = { ...sampleOrder, state: undefined, status: 'processing', delivery_type: 'home_delivery', isShippingSale: true };
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ['un abono', { ...sampleOrder, is_partial: true, amount_paid: 20000, remaining_balance: 30000 }, false],
      ['un envío contra entrega', { ...shipping, payment: null, payment_status: 'pending', remaining_balance: '0' }, false],
      ['un envío con saldo', { ...shipping, payment_status: 'succeeded', remaining_balance: '10000' }, false],
      ['una orden guardada que queda a crédito', { ...sampleOrder, isCreditSale: true, isSavedOrder: true, remaining_balance: '30000' }, false],
      ['una orden guardada a crédito ya saldada', { ...sampleOrder, isCreditSale: true, isSavedOrder: true, remaining_balance: '0' }, true],
      ['una venta directa a crédito', { ...sampleOrder, isCreditSale: true, isSavedOrder: false, remaining_balance: '30000' }, true],
      ['un envío pagado', { ...shipping, payment_status: 'succeeded', remaining_balance: '0' }, true],
      ['una venta pagada', sampleOrder, true],
    ];
    for (const [name, order, prints] of cases) {
      it(`${name}: ${prints ? 'sale' : 'no sale'}, y el despacho no se pierde`, async () => {
        activeFiscalAreasSignal.set([]);
        mockTicketService.shouldAutoPrint.and.resolveTo(true);
        mockDispatchTicketPrint.hasHeldSale.and.returnValue(true);
        const printReceipt = spyOn(component, 'printReceipt');
        fixture.componentRef.setInput('isOpen', true);
        fixture.componentRef.setInput('orderData', order);
        fixture.detectChanges();
        await fixture.whenStable();

        expect(printReceipt).toHaveBeenCalledTimes(prints ? 1 : 0);
        // Con ticket, el tiquete sale detrás de él (`printReceipt`); sin ticket, enseguida.
        const releases = mockDispatchTicketPrint.releaseSale.calls
          .allArgs()
          .filter((args: unknown[]) => args[0] === String(sampleOrder.id));
        expect(releases).toEqual(
          prints ? [] : [[String(sampleOrder.id), { afterReceipt: true }]],
        );
      });
    }
  });

  /**
   * El tiquete de la venta lo reserva el POS al cobrar y lo suelta esta ventana.
   * Aquí corre el servicio real: solo se simulan la impresora y el formato.
   */
  describe('despacho rápido — el tiquete sale una vez, detrás del ticket o la factura', () => {
    /** Lo que recibió la impresora, en orden. */
    let sent: string[];
    let service: DispatchTicketPrintService;
    let paper: { auto_print?: boolean; auto_print_after_pos_sale?: boolean };

    const homeOrder = {
      ...sampleOrder,
      state: 'processing',
      delivery_type: 'home_delivery',
      isShippingSale: true,
      total_paid: 50000,
      remaining_balance: 0,
    };
    const fiscal = (state: PosFiscalStatus['state'], reason?: string) =>
      ({
        order_id: 1001,
        state,
        ...(reason ? { reason } : {}),
        message: 'Mensaje de la DIAN',
        invoice_id: state === 'failed' ? null : 501,
        invoice_number: state === 'failed' ? null : 'FE-101',
        invoice_status: null,
        cufe: null,
        pdf_url: null,
        blockers: [],
        retry: null,
        contingency_deadline: null,
        invoice_data_token: null,
      }) as PosFiscalStatus;

    beforeEach(() => {
      localStorage.removeItem('vendix_dispatch_ticket_printed');
      sent = [];
      paper = { auto_print: true };
      mockToastService.show = jasmine.createSpy('show').and.returnValue('toast-1');
      mockToastService.dismiss = jasmine.createSpy('dismiss');
      service = Injector.create({
        providers: [
          { provide: DispatchTicketPrintService, useClass: DispatchTicketPrintService },
          {
            provide: DocumentPrintService,
            useValue: {
              printViaGateway: () => {
                sent.push('tiquete');
                return Promise.resolve({ documents: 1, pages: 1, copies: 1, format: 'thermal_80' });
              },
            },
          },
          {
            provide: PrintGatewayClientService,
            useValue: { getFormatDetail: () => of({ is_active: true, definition: { paper } }) },
          },
          { provide: ToastService, useValue: mockToastService },
          { provide: StoreSettingsFacade, useValue: mockStoreSettingsFacade },
        ],
      }).get(DispatchTicketPrintService);
      Object.assign(mockDispatchTicketPrint, {
        hasHeldSale: service.hasHeldSale.bind(service),
        releaseSale: service.releaseSale.bind(service),
        printAfterManualReceipt: service.printAfterManualReceipt.bind(service),
        deferUntilInvoice: service.deferUntilInvoice.bind(service),
        awaitsInvoice: service.awaitsInvoice.bind(service),
      });
      mockTicketService.shouldAutoPrint.and.resolveTo(true);
      mockTicketService.printTicket.and.callFake(() => {
        sent.push('ticket');
        return of(true);
      });
      activeFiscalAreasSignal.set(['invoicing']);
    });

    /** Lo que hace el POS al cobrar: reserva el tiquete y abre la confirmación. */
    function sell(
      choice: DispatchTicketPrintChoice | null,
      order: Record<string, unknown> = homeOrder,
      pickup = false,
    ): void {
      storeSettingsSignal.update((settings) => ({ ...settings, dispatch: { ticket_print: choice } }));
      service.holdForSale(
        {
          orderId: 1001,
          orderNumber: 'ORD-1001',
          dateFormatted: '',
          storeName: 'Tienda',
          customer: { name: 'Cliente', addressLine1: 'Calle 1' },
          items: [],
        },
        {
          origin: 'sale_completed',
          counterEnabled: false,
          order: order as PosDispatchPrintContext['order'],
        },
        { pickup },
      );
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', order);
      fixture.detectChanges();
    }
    async function settle(): Promise<void> {
      await fixture.whenStable();
      for (let i = 0; i < 30; i++) await Promise.resolve();
    }

    const choices: Array<[DispatchTicketPrintChoice, string[]]> = [
      ['never', ['ticket']],
      ['on_sale', ['ticket', 'tiquete']],
      ['on_dispatch', ['ticket']],
      ['both', ['ticket', 'tiquete']],
    ];

    for (const [choice, expected] of choices) {
      it(`${choice}: con ticket POS`, async () => {
        activeFiscalAreasSignal.set([]);
        sell(choice);
        await settle();
        expect(sent).toEqual(expected);
      });

      for (const state of ['issued', 'contingency', 'failed'] as const) {
        it(`${choice}: con factura electrónica «${state}», nada sale antes de la respuesta`, async () => {
          sell(choice);
          await settle();
          expect(sent).toEqual([]);
          component.onFiscalStatus(fiscal(state));
          component.onFiscalStatus(fiscal(state)); // la consulta repite el estado
          await settle();
          expect(sent).toEqual(expected);
        });
      }

      it(`${choice}: con la DIAN demorada sale el ticket a los 10 s y detrás el tiquete`, async () => {
        const flush = async () => {
          for (let i = 0; i < 40; i++) await Promise.resolve();
        };
        jasmine.clock().install();
        try {
          sell(choice);
          await flush();
          fixture.detectChanges();
          expect(component.awaitingFiscalPrint()).toBe(true);
          jasmine.clock().tick(9_999);
          await flush();
          expect(sent).toEqual([]);
          jasmine.clock().tick(1);
          await flush();
          expect(sent).toEqual(expected);
          jasmine.clock().tick(120_000);
          await flush();
          expect(sent).toEqual(expected);
        } finally {
          jasmine.clock().uninstall();
        }
      });
    }

    const invoiceCases: Array<[string, PosFiscalStatus['state'] | null, string[]]> = [
      ['aceptada', 'issued', ['ticket', 'ticket', 'tiquete']],
      ['rechazada', 'failed', ['ticket', 'tiquete']],
      ['sin respuesta, al tope de 60 s', null, ['ticket', 'tiquete']],
    ];
    for (const [label, state, expected] of invoiceCases) {
      it(`«Factura» a mano con la DIAN demorada (${label}): el tiquete la espera`, async () => {
        const flush = async () => {
          for (let i = 0; i < 40; i++) await Promise.resolve();
        };
        Object.assign(component, {
          dianConfigsLoading: signal(false),
          fiscalIndicator: () => ({ working: () => false, emitNow: () => true, refresh: () => true }),
        });
        jasmine.clock().install();
        try {
          sell('on_sale');
          await flush();
          component.createInvoice();
          jasmine.clock().tick(10_000);
          await flush();
          expect(sent).toEqual(['ticket']);
          if (state) component.onFiscalStatus(fiscal(state));
          else jasmine.clock().tick(50_000);
          await flush();
          expect(sent).toEqual(expected);
        } finally {
          jasmine.clock().uninstall();
        }
      });
    }

    it('con la impresión automática del ticket apagada, el tiquete sale igual', async () => {
      activeFiscalAreasSignal.set([]);
      mockTicketService.shouldAutoPrint.and.resolveTo(false);
      sell('on_sale');
      await settle();
      expect(sent).toEqual(['tiquete']);
    });

    it('«Factura» mientras se consulta si el ticket sale solo: el tiquete espera la factura', async () => {
      // Sin emisión automática y con el ticket apagado: solo manda el clic.
      let answer: (prints: boolean) => void = () => undefined;
      mockTicketService.shouldAutoPrint.and.returnValue(
        new Promise<boolean>((resolve) => (answer = resolve)),
      );
      spyOn(
        component as unknown as { shouldWaitForFiscalEmission(): boolean },
        'shouldWaitForFiscalEmission',
      ).and.returnValue(false);
      Object.assign(component, {
        dianConfigsLoading: signal(false),
        fiscalIndicator: () => ({ working: () => false, emitNow: () => true, refresh: () => true }),
      });
      sell('on_sale');
      await settle();
      component.createInvoice();
      answer(false);
      await settle();
      expect(sent).toEqual([]);
      component.onFiscalStatus(fiscal('issued'));
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });

    const unpaid = {
      ...homeOrder,
      state: 'pending_payment',
      payment_status: 'pending',
      payment: null,
      total_paid: 0,
      remaining_balance: 50000,
    };
    it('contra entrega sin pagar: sale el tiquete; el ticket espera al cobro', async () => {
      activeFiscalAreasSignal.set([]);
      sell('on_sale', unpaid);
      await settle();
      expect(sent).toEqual(['tiquete']);
    });

    it('recogida con saldo: sale su tiquete sin el ticket', async () => {
      activeFiscalAreasSignal.set([]);
      sell('never', { ...homeOrder, delivery_type: 'pickup', remaining_balance: 10000 }, true);
      await settle();
      expect(sent).toEqual(['tiquete']);
    });

    it('al cerrar mientras responde la DIAN, el tiquete espera al ticket que sale por fuera', async () => {
      let ticketDone: () => void = () => undefined;
      mockSaleTicket.afterCharge.and.returnValue(
        new Promise<void>((resolve) => (ticketDone = resolve)),
      );
      sell('never', { ...homeOrder, delivery_type: 'pickup', isShippingSale: false }, true);
      await settle();
      component.onModalClosed();
      await settle();
      expect(sent).toEqual([]);
      ticketDone();
      await settle();
      expect(sent).toEqual(['tiquete']);
    });

    it('«Ver detalle» mientras responde la DIAN: sale el ticket y detrás el tiquete', async () => {
      let ticketDone: () => void = () => undefined;
      mockSaleTicket.afterCharge.and.callFake(
        () =>
          new Promise<void>((resolve) => {
            ticketDone = () => {
              sent.push('ticket');
              resolve();
            };
          }),
      );
      sell('on_sale');
      await settle();
      component.goToOrderDetail();
      fixture.destroy();
      await settle();
      expect(mockSaleTicket.afterCharge).toHaveBeenCalledTimes(1);
      expect(sent).toEqual([]);
      ticketDone();
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });

    it('transferencia por verificar: no hay ticket que esperar y sale el tiquete', async () => {
      const transfer_charge = { payment: { id: 9 } };
      sell('on_sale', { ...unpaid, awaiting_transfer: true, transfer_charge });
      await settle();
      expect(sent).toEqual(['tiquete']);
      // Si el asistente la valida después, el ticket sale en este equipo.
      expect(mockSaleTicket.trackTransfer.calls.mostRecent().args[1]).toEqual(transfer_charge);
    });

    it('si el ticket falla, el tiquete sale igual', async () => {
      spyOn(console, 'error');
      activeFiscalAreasSignal.set([]);
      mockTicketService.printTicket.and.callFake(() => {
        sent.push('ticket');
        return throwError(() => new Error('Sin papel'));
      });
      sell('on_sale');
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });

    it('«Nueva venta» mientras responde la DIAN no se traga el tiquete ni lo repite', async () => {
      sell('on_sale');
      await settle();
      component.startNewSale();
      component.startNewSale();
      await settle();
      expect(sent).toEqual(['tiquete']);
    });

    it('«Imprimir» después no repite el tiquete que ya salió', async () => {
      activeFiscalAreasSignal.set([]);
      sell('on_sale');
      await settle();
      component.printReceipt();
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete', 'ticket']);
    });

    it('sin elección, «Imprimir» lleva el tiquete del envío como siempre', async () => {
      activeFiscalAreasSignal.set([]);
      mockTicketService.shouldAutoPrint.and.resolveTo(false);
      paper = { auto_print: false };
      sell(null);
      await settle();
      expect(sent).toEqual([]);
      component.printReceipt();
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });

    it('sin elección manda el formato: el envío imprime después del ticket', async () => {
      activeFiscalAreasSignal.set([]);
      sell(null);
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });

    it('mostrador no lleva tiquete, aunque la tienda elija «Ambos»', async () => {
      activeFiscalAreasSignal.set([]);
      sell('both', { ...homeOrder, delivery_type: 'direct_delivery', isShippingSale: false });
      await settle();
      expect(sent).toEqual(['ticket']);
    });

    it('recogida conserva su tiquete con el ticket, aunque los envíos estén en «Nunca»', async () => {
      activeFiscalAreasSignal.set([]);
      sell('never', { ...homeOrder, delivery_type: 'pickup', isShippingSale: false }, true);
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });

    it('recogida sin reserva: «Imprimir» lleva su tiquete aunque venga como venta con envío', async () => {
      activeFiscalAreasSignal.set([]);
      mockTicketService.shouldAutoPrint.and.resolveTo(false);
      storeSettingsSignal.update((settings) => ({ ...settings, dispatch: { ticket_print: 'on_sale' } }));
      fixture.componentRef.setInput('isOpen', true);
      // Como la arma el POS: con `isShippingSale` y sin `delivery_type`.
      fixture.componentRef.setInput('orderData', {
        ...homeOrder,
        delivery_type: undefined,
        isShippingSale: true,
        isPickupSale: true,
      });
      fixture.detectChanges();
      await settle();
      component.printReceipt();
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });

    it('`auto_print_after_pos_sale` sigue imprimiendo la mesa pagada, después del ticket', async () => {
      activeFiscalAreasSignal.set([]);
      paper = { auto_print: true, auto_print_after_pos_sale: true };
      sell('never', { ...homeOrder, state: 'finished', delivery_type: 'dine_in', isShippingSale: false });
      await settle();
      expect(sent).toEqual(['ticket', 'tiquete']);
    });
  });

  // QUI-1070: «¡Venta Completada!» mostraba «27/11/2026, 02:11:48» (es-AR:
  // 12 h sin a. m./p. m. y en la zona del navegador). Debe usar el formato del
  // tiquete impreso (QUI-997) y la zona horaria de la tienda.
  describe('fecha de la venta (QUI-1070)', () => {
    const normalize = (text: string) => text.replace(/[\u00A0\u202F]/g, ' ');

    it('una venta de la tarde muestra la hora con p. m., sin segundos', () => {
      fixture.componentRef.setInput('orderData', {
        ...sampleOrder,
        created_at: '2026-11-27T19:11:48Z',
      });

      const date = normalize(component.derivedCurrentDate());
      expect(date).toContain('27/11/26');
      expect(date).toContain('2:11');
      expect(date).toContain('p. m.');
      expect(date).not.toContain('02:11:48');
      expect(date).not.toContain(':48');
    });

    it('una venta de la mañana muestra la hora con a. m.', () => {
      fixture.componentRef.setInput('orderData', {
        ...sampleOrder,
        created_at: '2026-11-27T13:05:00Z',
      });

      const date = normalize(component.derivedCurrentDate());
      expect(date).toContain('8:05');
      expect(date).toContain('a. m.');
    });

    it('usa la zona horaria de la tienda, no la del navegador', () => {
      mockStoreSettingsFacade.timezone.set('Europe/Madrid');
      fixture.componentRef.setInput('orderData', {
        ...sampleOrder,
        created_at: '2026-11-27T19:11:48Z',
      });

      const date = normalize(component.derivedCurrentDate());
      expect(date).toContain('8:11');
      expect(date).toContain('p. m.');
    });
  });
  /**
   * pos-venta-completada — pie del modal «¡Venta completada!».
   * R1: Imprimir, Factura y Ver detalle siempre visibles y habilitados.
   * R2: Imprimir saca el ticket aunque la FE esté en camino.
   * R3: cada rama de Factura. R4: ninguna espera se queda pegada.
   */
  describe('pos-venta-completada — acciones del pie', () => {
    const loading$ = new BehaviorSubject<boolean>(false);
    const configsError$ = new BehaviorSubject<string | null>(null);
    const configsErrorStatus$ = new BehaviorSubject<number | null>(null);
    let gate: { configured: boolean; reason: string | null; default: null };
    let indicator: {
      working: ReturnType<typeof signal<boolean>>;
      emitNow: jasmine.Spy;
      refresh: jasmine.Spy;
    };

    const fiscal = (
      state: PosFiscalStatus['state'],
      extra: Partial<PosFiscalStatus> = {},
    ): PosFiscalStatus => ({
      order_id: 1001,
      state,
      message: `mensaje ${state}`,
      invoice_id: null,
      invoice_number: null,
      invoice_status: null,
      cufe: null,
      pdf_url: null,
      blockers: [],
      retry: null,
      contingency_deadline: null,
      invoice_data_token: null,
      ...extra,
    });

    const open = async (order: any = sampleOrder) => {
      mockStore.select.and.callFake((selector: unknown) => {
        if (selector === selectDianConfigsLoading) return loading$;
        if (selector === selectDianConfigStatus) return of(gate);
        if (selector === selectDianConfigsError) return configsError$;
        if (selector === selectDianConfigsErrorStatus) return configsErrorStatus$;
        return of({ configured: true, reason: null });
      });
      fixture = TestBed.createComponent(PosOrderConfirmationComponent);
      component = fixture.componentInstance;
      // Doble del indicador con su contrato real: no arranca otra consulta
      // mientras hay una en vuelo (`working`).
      indicator = {
        working: signal(false),
        emitNow: jasmine.createSpy('emitNow').and.callFake(() => !indicator.working()),
        refresh: jasmine.createSpy('refresh').and.callFake(() => !indicator.working()),
      };
      (component as any).fiscalIndicator = () => indicator;
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', order);
      fixture.detectChanges();
      await fixture.whenStable();
    };

    const footerButton = (testId: string): ButtonStub | null => {
      const de = fixture.debugElement.query(By.css(`app-button[data-testid="${testId}"]`));
      return de ? (de.componentInstance as ButtonStub) : null;
    };

    beforeEach(() => {
      loading$.next(false);
      configsError$.next(null);
      configsErrorStatus$.next(null);
      gate = { configured: true, reason: null, default: null };
      activeFiscalAreasSignal.set([]);
    });

    it('R1: los tres botones se ven y ninguno se deshabilita, aunque la FE esté en camino, la config DIAN cargando o la orden no esté pagada', async () => {
      await open({ ...sampleOrder, state: 'draft', payment_status: 'pending', payment: undefined });
      component.awaitingFiscalPrint.set(true);
      component.fiscalStatus.set(fiscal('pending'));
      loading$.next(true);
      fixture.detectChanges();

      for (const id of ['confirm-print', 'confirm-invoice', 'confirm-detail']) {
        const button = footerButton(id);
        expect(button).withContext(id).not.toBeNull();
        expect(button!.disabled()).withContext(id).toBe(false);
      }
      expect(footerButton('confirm-print')!.loading()).toBe(false);

      component.fiscalStatus.set(fiscal('issued', { invoice_number: 'FE-9' }));
      fixture.detectChanges();
      expect(footerButton('confirm-invoice')!.disabled()).toBe(false);
    });

    it('R2: Imprimir saca el ticket POS (explicit) aunque la auto-impresión esté esperando la FE', async () => {
      await open();
      component.awaitingFiscalPrint.set(true);
      fixture.detectChanges();

      component.printReceipt();

      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
      expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('explicit');
      expect(component.printing()).toBe(false);
    });

    it('R1: Imprimir con una impresión en vuelo avisa en vez de imprimir dos veces, y el loading tiene tope', async () => {
      await open();
      jasmine.clock().install();
      try {
        // La impresión no contesta nunca.
        mockTicketService.printTicket.and.returnValue(NEVER);
        component.printReceipt();
        expect(component.printing()).toBe(true);

        component.printReceipt();
        expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
        expect(mockToastService.info).toHaveBeenCalledWith('La impresión de esta venta ya está en curso.');

        jasmine.clock().tick(PosOrderConfirmationComponent.PRINT_ACTION_TIMEOUT_MS);
        expect(component.printing()).toBe(false);
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('R1: Ver detalle siempre lleva al detalle de la orden', async () => {
      await open();
      const emitted: string[] = [];
      component.viewDetail.subscribe((id) => emitted.push(id));

      component.goToOrderDetail();

      expect(emitted).toEqual(['1001']);
    });

    it('R3: sin FE configurada abre la vista de bloqueo con su razón, sin cargar ni emitir', async () => {
      gate = { configured: false, reason: 'no_resolution', default: null };
      await open();

      component.createInvoice();

      expect(component.isNotConfiguredModalOpen()).toBe(true);
      expect(component.notConfiguredReason()).toBe('no_resolution' as any);
      expect(component.creatingInvoice()).toBe(false);
      expect(indicator.emitNow).not.toHaveBeenCalled();
    });

    it('permisos-cajero: sin invoicing:read, «Factura» avisa del permiso faltante (no_permission), no «sin configuración», y no carga ni emite', async () => {
      mockAuthFacade.hasPermission.and.callFake((p: string) => p !== 'invoicing:read');
      gate = { configured: false, reason: null, default: null };
      await open();

      component.createInvoice();

      expect(component.isNotConfiguredModalOpen()).toBe(true);
      expect(component.notConfiguredReason()).toBe('no_permission');
      expect(component.creatingInvoice()).toBe(false);
      expect(indicator.emitNow).not.toHaveBeenCalled();
      expect(mockStore.dispatch).not.toHaveBeenCalledWith(InvoicingActions.loadDianConfigs());
    });

    it('permisos-cajero r1 H4: si leer la config DIAN da 403, «Factura» avisa del permiso faltante (no_permission), no «sin configuración»', async () => {
      gate = { configured: false, reason: 'missing', default: null };
      configsError$.next('No tienes permiso');
      configsErrorStatus$.next(403);
      await open();

      component.createInvoice();

      expect(component.isNotConfiguredModalOpen()).toBe(true);
      expect(component.notConfiguredReason()).toBe('no_permission');
      expect(component.creatingInvoice()).toBe(false);
      expect(indicator.emitNow).not.toHaveBeenCalled();
    });

    it('permisos-cajero r1 H4: si leer la config DIAN falla (500), avisa que se reintente y la segunda pulsación vuelve a cargar', async () => {
      gate = { configured: false, reason: 'missing', default: null };
      configsError$.next('Error del servidor');
      configsErrorStatus$.next(500);
      await open();
      mockStore.dispatch.calls.reset();

      component.createInvoice();

      expect(component.isNotConfiguredModalOpen()).toBe(false);
      expect(mockToastService.warning).toHaveBeenCalledWith(
        'No se pudo consultar la configuración DIAN. Intenta de nuevo.',
      );
      expect(component.creatingInvoice()).toBe(false);
      expect(indicator.emitNow).not.toHaveBeenCalled();

      // Segunda pulsación: vuelve a pedir la config y espera su resultado.
      mockStore.dispatch.and.callFake((action: { type: string }) => {
        if (action.type === InvoicingActions.loadDianConfigs.type) {
          configsError$.next(null);
          configsErrorStatus$.next(null);
          loading$.next(true);
        }
      });
      component.createInvoice();

      expect(mockStore.dispatch).toHaveBeenCalledWith(InvoicingActions.loadDianConfigs());
      expect(component.creatingInvoice()).toBe(true);
      expect(component.isNotConfiguredModalOpen()).toBe(false);
    });

    it('permisos-cajero: con invoicing:read y sin configuración DIAN, la razón sigue siendo missing', async () => {
      gate = { configured: false, reason: 'missing', default: null };
      await open();

      component.createInvoice();

      expect(component.isNotConfiguredModalOpen()).toBe(true);
      expect(component.notConfiguredReason()).toBe('missing');
      expect(indicator.emitNow).not.toHaveBeenCalled();
    });

    it('R3: con la config DIAN cargando, el clic espera el resultado en vez de tragarse (sin config ⇒ bloqueo)', async () => {
      loading$.next(true);
      gate = { configured: false, reason: 'missing', default: null };
      await open();

      component.createInvoice();
      expect(component.creatingInvoice()).toBe(true);
      expect(component.isNotConfiguredModalOpen()).toBe(false);

      loading$.next(false);
      fixture.detectChanges();
      await fixture.whenStable();

      expect(component.isNotConfiguredModalOpen()).toBe(true);
      expect(component.creatingInvoice()).toBe(false);
    });

    it('R3: con la config DIAN cargando y luego configurada, el mismo clic emite', async () => {
      loading$.next(true);
      await open();

      component.createInvoice();
      expect(indicator.emitNow).not.toHaveBeenCalled();

      loading$.next(false);
      fixture.detectChanges();
      await fixture.whenStable();

      expect(indicator.emitNow).toHaveBeenCalledTimes(1);
    });

    it('R4: la config DIAN que nunca termina de cargar no deja el botón pegado', async () => {
      loading$.next(true);
      await open();
      jasmine.clock().install();
      try {
        component.createInvoice();
        jasmine.clock().tick(PosOrderConfirmationComponent.INVOICE_CONFIG_WAIT_MS);
        expect(component.creatingInvoice()).toBe(false);
        expect(mockToastService.warning).toHaveBeenCalledWith(
          'No se pudo verificar la configuración de facturación electrónica. Intenta de nuevo.',
        );
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('R3/R6.1: con FE configurada y emisión automática APAGADA, el clic manual emite, y al ser aceptada imprime la FE y avisa', async () => {
      storeSettingsSignal.set({ invoicing: { pos: { auto_emit: false } } });
      await open();
      mockTicketService.printTicket.calls.reset();

      component.createInvoice();
      expect(indicator.emitNow).toHaveBeenCalledTimes(1);
      expect(component.creatingInvoice()).toBe(true);

      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-101' }));

      expect(component.creatingInvoice()).toBe(false);
      expect(mockToastService.success).toHaveBeenCalledWith('Factura FE-101 aceptada por la DIAN');
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
      expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('explicit');
    });

    it('R6.1: emitida a mano en contingencia también se imprime', async () => {
      await open();
      mockTicketService.printTicket.calls.reset();

      component.createInvoice();
      component.onFiscalStatus(fiscal('contingency', { invoice_number: 'FE-7', message: 'Expedida en contingencia.' }));

      expect(mockToastService.warning).toHaveBeenCalledWith('Expedida en contingencia.');
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    });

    it('H1/R6.1: la emisión manual que responde pending se imprime (explicit) cuando el sondeo la ve aceptada', async () => {
      await open();
      mockTicketService.printTicket.calls.reset();

      component.createInvoice();
      expect(indicator.emitNow).toHaveBeenCalledTimes(1);

      // La DIAN tarda: el POST vence y responde pending. El loading se apaga.
      component.onFiscalStatus(fiscal('pending'));
      expect(component.creatingInvoice()).toBe(false);
      expect(mockTicketService.printTicket).not.toHaveBeenCalled();

      // Otro sondeo todavía pending: sin toast repetido ni impresión.
      mockToastService.info.calls.reset();
      component.onFiscalStatus(fiscal('pending'));
      expect(mockToastService.info).not.toHaveBeenCalled();
      expect(mockTicketService.printTicket).not.toHaveBeenCalled();

      // El sondeo la ve aceptada: sale la FE que el cajero pidió.
      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-55' }));
      expect(mockToastService.success).toHaveBeenCalledWith('Factura FE-55 aceptada por la DIAN');
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
      expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('explicit');

      // Sondeos posteriores con el mismo estado no reimprimen.
      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-55' }));
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    });

    it('H1: sin clic manual, un pending que pasa a issued no imprime por la vía manual', async () => {
      await open();
      mockTicketService.printTicket.calls.reset();

      component.onFiscalStatus(fiscal('pending'));
      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-56' }));

      expect(mockTicketService.printTicket).not.toHaveBeenCalled();
    });

    it('H3: clic en «Factura» mientras la auto-impresión espera la FE ⇒ al aceptarse sale la FE explícita', async () => {
      storeSettingsSignal.set({ invoicing: { pos: { auto_emit: true } } });
      await open();
      component.awaitingFiscalPrint.set(true);
      component.onFiscalStatus(fiscal('pending'));
      mockTicketService.printTicket.calls.reset();

      component.createInvoice();
      expect(indicator.refresh).toHaveBeenCalledTimes(1);
      expect(indicator.emitNow).not.toHaveBeenCalled();

      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-77' }));

      expect(component.awaitingFiscalPrint()).toBe(false);
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
      expect(mockTicketService.printTicket.calls.mostRecent().args[1].trigger).toBe('explicit');
      const acceptedToasts = mockToastService.success.calls
        .allArgs()
        .filter((args: unknown[]) => args[0] === 'Factura FE-77 aceptada por la DIAN');
      expect(acceptedToasts.length).toBe(1);
    });

    it('R3: doble clic durante la emisión no emite dos veces', async () => {
      await open();

      component.createInvoice();
      component.createInvoice();

      expect(indicator.emitNow).toHaveBeenCalledTimes(1);
    });

    it('R3: ya emitida ⇒ no reemite, reimprime y avisa «Esta venta ya tiene factura electrónica X»', async () => {
      await open();
      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-9', cufe: 'abc' }));
      mockTicketService.printTicket.calls.reset();

      component.createInvoice();

      expect(indicator.emitNow).not.toHaveBeenCalled();
      expect(mockToastService.info).toHaveBeenCalledWith('Esta venta ya tiene factura electrónica FE-9.');
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
      expect(mockTicketService.printTicket.calls.mostRecent().args[0].electronicInvoice).toEqual(
        jasmine.objectContaining({ number: 'FE-9' }),
      );
      expect(component.creatingInvoice()).toBe(false);
    });

    it('R3: con un envío en curso (pending) consulta el estado y no reemite', async () => {
      await open();
      component.onFiscalStatus(fiscal('pending'));

      component.createInvoice();

      expect(indicator.refresh).toHaveBeenCalledTimes(1);
      expect(indicator.emitNow).not.toHaveBeenCalled();

      component.onFiscalStatus(fiscal('pending'));
      expect(component.creatingInvoice()).toBe(false);
      expect(mockToastService.info).toHaveBeenCalledWith(
        'El documento electrónico va en camino. La venta ya está registrada.',
      );
    });

    it('H1 r2: «Factura» aceptada con «Imprimir» en vuelo ⇒ la FE sale al liberarse la impresora, una sola vez', async () => {
      await open();
      const ticket$ = new Subject<unknown>();
      mockTicketService.printTicket.calls.reset();
      mockTicketService.printTicket.and.returnValue(ticket$);

      // El cajero pulsa «Imprimir» (ticket en vuelo) y luego «Factura».
      component.printReceipt();
      expect(component.printing()).toBe(true);
      component.createInvoice();
      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-88' }));

      // No se pierde ni se avisa «ya está en curso»: queda esperando.
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
      expect(mockToastService.info).not.toHaveBeenCalledWith('La impresión de esta venta ya está en curso.');

      // Termina el ticket: sale la FE (explicit) con su número.
      mockTicketService.printTicket.and.returnValue(of(true));
      ticket$.next(true);
      ticket$.complete();

      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(2);
      const last = mockTicketService.printTicket.calls.mostRecent().args;
      expect(last[1].trigger).toBe('explicit');
      expect(last[0].electronicInvoice).toEqual(jasmine.objectContaining({ number: 'FE-88' }));

      // Un sondeo posterior no la reimprime.
      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-88' }));
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(2);
    });

    it('H2 r2: «Factura» sobre un pending sintético (fallo de red) emite en el mismo clic si el backend confirma que no hay documento', async () => {
      await open();
      component.onFiscalStatus(fiscal('pending'));

      component.createInvoice();
      expect(indicator.refresh).toHaveBeenCalledTimes(1);
      expect(indicator.emitNow).not.toHaveBeenCalled();

      component.onFiscalStatus(fiscal('not_applicable', { reason: 'not_emitted', message: 'Pulsa «Factura» para emitirla.' }));

      expect(indicator.emitNow).toHaveBeenCalledTimes(1);
      expect(component.creatingInvoice()).toBe(true);
      expect(mockToastService.info).not.toHaveBeenCalledWith('Pulsa «Factura» para emitirla.');

      // La emisión de ese mismo clic se resuelve y se imprime.
      mockTicketService.printTicket.calls.reset();
      component.onFiscalStatus(fiscal('issued', { invoice_number: 'FE-90' }));
      expect(component.creatingInvoice()).toBe(false);
      expect(mockTicketService.printTicket).toHaveBeenCalledTimes(1);
    });

    it('H2 r2: una consulta que responde not_applicable por otra razón no emite', async () => {
      await open();
      component.onFiscalStatus(fiscal('pending'));

      component.createInvoice();
      component.onFiscalStatus(fiscal('not_applicable', { reason: 'nothing_to_invoice', message: 'No aplica.' }));

      expect(indicator.emitNow).not.toHaveBeenCalled();
      expect(component.creatingInvoice()).toBe(false);
      expect(mockToastService.info).toHaveBeenCalledWith('No aplica.');
    });

    it('R3: si la DIAN la rechaza, toast con el motivo y el botón vuelve a quedar usable', async () => {
      await open();

      component.createInvoice();
      component.onFiscalStatus(fiscal('failed', { message: 'Falta el NIT del cliente.' }));

      expect(mockToastService.error).toHaveBeenCalledWith('Falta el NIT del cliente.');
      expect(component.creatingInvoice()).toBe(false);

      component.createInvoice();
      expect(indicator.emitNow).toHaveBeenCalledTimes(2);
    });

    it('R4: sin respuesta de la emisión, el loading sale por tiempo límite con un mensaje claro', async () => {
      await open();
      jasmine.clock().install();
      try {
        component.createInvoice();
        expect(component.creatingInvoice()).toBe(true);

        jasmine.clock().tick(PosOrderConfirmationComponent.INVOICE_ACTION_TIMEOUT_MS);

        expect(component.creatingInvoice()).toBe(false);
        expect(mockToastService.warning).toHaveBeenCalledWith(
          jasmine.stringContaining('La factura está tardando más de lo normal'),
        );
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('R4: el clic con la consulta automática en vuelo no se pierde: espera el estado y emite', async () => {
      await open();
      indicator.working.set(true);

      component.createInvoice();
      expect(component.creatingInvoice()).toBe(true);

      // Llega la consulta automática: la venta no tiene factura todavía.
      indicator.working.set(false);
      component.onFiscalStatus(fiscal('not_applicable', { reason: 'not_emitted' }));

      expect(indicator.emitNow).toHaveBeenCalledTimes(1);
      expect(component.creatingInvoice()).toBe(true);
    });
  });

  describe('QUI-1358 — «Imprimir comanda»', () => {
    const row = (ticketId: number, extra: Record<string, unknown> = {}) => ({
      id: ticketId * 10,
      status: 'pending',
      kitchen_ticket_id: ticketId,
      kitchen_ticket: { id: ticketId, status: 'pending' },
      ...extra,
    });
    const orderWith = (...rows: unknown[]) => ({
      id: 1001,
      order_items: rows.map((r) => ({ kitchen_ticket_items: [r] })),
    });
    const sale = { ...sampleOrder, kitchenExpected: true };
    let getOrder: jasmine.Spy;

    const button = (): ButtonStub | null =>
      fixture.debugElement.query(By.css('app-button[data-testid="confirm-kitchen-print"]'))
        ?.componentInstance ?? null;
    const settle = async () => {
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const open = async (order: unknown = sale) => {
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('orderData', order);
      fixture.detectChanges();
      await settle();
    };

    beforeEach(() => {
      activeFiscalAreasSignal.set([]);
      isRestaurantSignal.set(true);
      kitchenModeSignal.set('physical');
      getOrder = TestBed.inject(StoreOrdersService).getOrderById as jasmine.Spy;
      getOrder.and.returnValue(of(orderWith(row(7), row(8), row(7))));
    });

    for (const mode of ['physical', 'hybrid'] as const) {
      it(`cocina ${mode}: el botón sale e imprime todas las comandas de la venta`, async () => {
        kitchenModeSignal.set(mode);
        await open();
        expect(getOrder).toHaveBeenCalledOnceWith('1001');
        button()!.clicked.emit();
        expect(mockKitchenPrint.printTickets).toHaveBeenCalledOnceWith([7, 8]);
      });
    }

    it('QUI-1518: en híbrida no imprime lo que solo está «Por entregar» en el KDS; sí la hoja de papel', async () => {
      kitchenModeSignal.set('hybrid');
      getOrder.and.returnValue(
        of({ ...orderWith(row(7), row(8, { is_delivery_only: true })), kitchen_paper_ticket_ids: [9] }),
      );
      await open();
      button()!.clicked.emit();
      expect(mockKitchenPrint.printTickets).toHaveBeenCalledOnceWith([7, 9]);
    });

    it('no sale (ni consulta la orden) con cocina digital ni en otra industria', async () => {
      kitchenModeSignal.set('virtual');
      await open();
      expect(button()).toBeNull();

      kitchenModeSignal.set('physical');
      isRestaurantSignal.set(false);
      await settle();
      expect(button()).toBeNull();
      expect(getOrder).not.toHaveBeenCalled();
    });

    it('no sale si la venta no lleva platos: sin tickets, cancelados o solo «Por entregar»', async () => {
      kitchenModeSignal.set('hybrid');
      const cases = [
        orderWith(),
        orderWith(row(7, { status: 'cancelled' })),
        orderWith(row(7, { is_delivery_only: true })),
      ];
      for (const [i, order] of cases.entries()) {
        getOrder.and.returnValue(of(order));
        await open({ ...sale, id: 2000 + i });
        expect(button()).withContext(`caso ${i}`).toBeNull();
      }
    });

    it('cocina física: con todo entregado no ofrece una hoja vacía; híbrida sí reimprime', async () => {
      getOrder.and.returnValue(of(orderWith(row(7, { status: 'delivered' }))));
      await open();
      expect(button()).toBeNull();

      kitchenModeSignal.set('hybrid');
      await open({ ...sale, id: 1002 });
      expect(button()).not.toBeNull();
    });

    it('espera los tickets y se activa solo; sin platos esperados no aparece mientras lee', async () => {
      const reading = new Subject<unknown>();
      getOrder.and.returnValue(reading);
      await open();
      expect(button()!.loading()).toBeTrue();
      component.printKitchenTickets();
      expect(mockKitchenPrint.printTickets).not.toHaveBeenCalled();

      reading.next(orderWith(row(7)));
      await settle();
      expect(button()!.loading()).toBeFalse();

      getOrder.and.returnValue(NEVER);
      await open({ ...sampleOrder, id: 1002 });
      expect(button()).toBeNull();
    });

    it('un doble toque imprime una vez; al terminar se puede reimprimir', async () => {
      let done!: () => void;
      mockKitchenPrint.printTickets.and.returnValue(new Promise<void>((r) => (done = r)));
      await open();
      component.printKitchenTickets();
      component.printKitchenTickets();
      await Promise.resolve();
      fixture.detectChanges();
      expect(mockKitchenPrint.printTickets).toHaveBeenCalledTimes(1);
      expect(button()!.loading()).toBeTrue();

      done();
      await settle();
      expect(button()!.loading()).toBeFalse();
      component.printKitchenTickets();
      expect(mockKitchenPrint.printTickets).toHaveBeenCalledTimes(2);
    });

    it('si no se pudo leer la orden, el botón queda y el toque reintenta e imprime', async () => {
      spyOn(console, 'error');
      getOrder.and.returnValue(throwError(() => new Error('red')));
      await open();
      expect(button()!.loading()).toBeFalse();

      component.printKitchenTickets();
      expect(mockToastService.error).toHaveBeenCalledWith('No se pudo cargar la comanda. Intenta de nuevo.');

      getOrder.and.returnValue(of(orderWith(row(7))));
      component.printKitchenTickets();
      expect(mockKitchenPrint.printTickets).toHaveBeenCalledOnceWith([7]);
    });

    it('si la lectura no responde, a los 30 s se libera y el toque reintenta', async () => {
      spyOn(console, 'error');
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date());
      try {
        getOrder.and.returnValue(NEVER);
        fixture.componentRef.setInput('isOpen', true);
        fixture.componentRef.setInput('orderData', sale);
        fixture.detectChanges();
        expect(component.kitchenPrintBusy()).toBeTrue();

        jasmine.clock().tick(PosOrderConfirmationComponent.PRINT_ACTION_TIMEOUT_MS);
        expect(component.kitchenPrintBusy()).toBeFalse();
        expect(component.showKitchenPrint()).toBeTrue();

        getOrder.and.returnValue(of(orderWith(row(7))));
        component.printKitchenTickets();
        expect(mockKitchenPrint.printTickets).toHaveBeenCalledOnceWith([7]);
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('la respuesta tardía de la venta anterior no pone su comanda en la nueva', async () => {
      const first = new Subject<unknown>();
      getOrder.and.returnValue(first);
      await open();
      getOrder.and.returnValue(of(orderWith(row(9))));
      await open({ ...sale, id: 1002 });
      first.next(orderWith(row(7)));
      component.printKitchenTickets();
      expect(mockKitchenPrint.printTickets).toHaveBeenCalledOnceWith([9]);
    });
  });
});
