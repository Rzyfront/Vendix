import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import {
  OrderRefundModalComponent,
  parseCustomTipInput,
} from './order-refund-modal.component';
import { StoreOrdersService } from '../../services/store-orders.service';
import { InventoryService } from '../../../inventory/services/inventory.service';
import type {
  CreateRefundRequest,
  Order,
  RefundCalculationResult,
  RefundRecord,
} from '../../interfaces/order.interface';

describe('OrderRefundModalComponent — reusar por defecto y propina (QUI-1300)', () => {
  let fixture: ComponentFixture<OrderRefundModalComponent>;
  let refunds: Subject<RefundRecord[]>;
  let locations: Subject<{ data: { id: number; name: string; code: string; is_default: boolean }[] }>;
  let methods: Subject<{ methods: []; bank_accounts: [] }>;
  let previewRefund: jasmine.Spy;

  beforeEach(async () => {
    refunds = new Subject();
    locations = new Subject();
    methods = new Subject();
    previewRefund = jasmine.createSpy('previewRefund').and.returnValue(new Subject());
    await TestBed.configureTestingModule({
      imports: [OrderRefundModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: {
          getOrderRefunds: jasmine.createSpy().and.returnValue(refunds),
          getAvailableRefundMethods: jasmine.createSpy().and.returnValue(methods),
          previewRefund,
        } },
        { provide: InventoryService, useValue: {
          getLocations: jasmine.createSpy().and.returnValue(locations),
        } },
      ],
    }).overrideComponent(OrderRefundModalComponent, {
      set: { template: '', imports: [] },
    }).compileComponents();
    fixture = TestBed.createComponent(OrderRefundModalComponent);
  });

  afterEach(() => fixture.destroy());

  function open(count: number, extra: Partial<Order> = {}): OrderRefundModalComponent {
    fixture.componentRef.setInput('order', {
      id: 42,
      ...extra,
      order_items: Array.from({ length: count }, (_, index) => ({
        id: index + 1, product_name: `Plato ${index + 1}`, quantity: 2,
        unit_price: 10000, total_price: 20000, inventory_consumed_at_fire: true,
        products: { product_type: 'prepared' },
      })),
    } as unknown as Order);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    locations.next({ data: [{ id: 7, name: 'Principal', code: 'MAIN', is_default: true }] });
    refunds.next([]);
    methods.next({ methods: [], bank_accounts: [] });
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('preselecciona reabastecer los insumos de un plato ya disparado', () => {
    const component = open(1);
    expect(component.refundItems()[0].isFiredDish).toBeTrue();
    expect(component.refundItems()[0].inventoryAction).toBe('restock');
    expect(component.refundItems()[0].locationId).toBe(7);
  });

  it('envía reabastecer para todos los platos seleccionados de un reembolso múltiple', () => {
    const component = open(3);
    component.toggleSelectAll();
    const dto = component['buildDto']();
    expect(dto.items).toHaveSize(3);
    expect(dto.items.every((item) => item.inventory_action === 'restock')).toBeTrue();
  });

  it('respeta dar de baja o no devolver cuando el usuario cambia la selección', () => {
    const component = open(2);
    component.toggleSelectAll();
    component.setInventoryAction(1, 'write_off');
    component.setInventoryAction(2, 'no_return');
    component.currentStep.set(1);
    fixture.detectChanges();
    expect(component['buildDto']().items.map((item) => item.inventory_action))
      .toEqual(['write_off', 'no_return']);
  });

  it('reinicia la selección de inventario al abrir otro reembolso', () => {
    const component = open(1);
    component.setInventoryAction(1, 'write_off');
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    open(2);
    expect(component.refundItems().map((item) => item.inventoryAction)).toEqual(['restock', 'restock']);
    expect(component.selectedItems()).toHaveSize(0);
  });

  describe('QUI-1300 — propina completa, otro valor o ninguna', () => {
    it('con propina, «Devolver completa» viene elegida por defecto y envía tip_mode=full', () => {
      const component = open(1, { tip_amount: '11300.00' } as Partial<Order>);
      component.toggleSelectAll();
      expect(component.hasTip()).toBeTrue();
      expect(component.tipMode()).toBe('full');
      expect(component.tipTotal()).toBe(11300);
      expect(component.tipRefundable()).toBe(11300);
      expect(component['buildDto']().tip_mode).toBe('full');
      expect(component['buildDto']().include_tip).toBeTrue();
    });

    it('«Otro valor» de $5.000 actualiza el total en vivo, envía tip_mode=amount y avisa que quedan $6.300', () => {
      const component = open(1, { tip_amount: 11300 } as Partial<Order>);
      component.toggleSelectAll();
      component.preview.set({
        items: [], subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0,
        tip_total: 11300, tip_already_refunded: 0, tip_pending: 11300,
        tip_refund: 11300, tip_refundable: 11300, total_refund: 67800,
        is_full_refund: false, already_refunded: 0, max_refundable: 124300,
      });

      component.selectTipMode('amount');
      component.onCustomTipChange('5000');

      expect(component.customTipError()).toBeNull();
      expect(component.effectiveTipRefund()).toBe(5000);
      expect(component.effectiveTotalRefund()).toBe(61500);
      expect(component.tipLeftBehind()).toBe(6300);
      expect(component.canSubmit()).toBeTrue();
      expect(component['buildDto']()).toEqual(
        jasmine.objectContaining({ tip_mode: 'amount', tip_amount: 5000 }),
      );
    });

    it('«No devolver propina» quita la propina del total y marca aviso de orden incompleta', () => {
      const component = open(1, { tip_amount: 11300 } as Partial<Order>);
      component.toggleSelectAll();
      component.preview.set({
        items: [], subtotal_refund: 113000, tax_refund: 0, shipping_refund: 0,
        tip_total: 11300, tip_already_refunded: 0, tip_pending: 11300,
        tip_refund: 0, tip_refundable: 11300, total_refund: 113000,
        is_full_refund: false, already_refunded: 0, max_refundable: 124300,
      });

      component.selectTipMode('none');

      expect(component['buildDto']().tip_mode).toBe('none');
      expect(component['buildDto']().include_tip).toBeFalse();
      expect(component.effectiveTipRefund()).toBe(0);
      expect(component.effectiveTotalRefund()).toBe(113000);
      expect(component.tipLeftBehind()).toBe(11300);
      expect(component.effectiveIsFullRefund()).toBeFalse();
    });

    it('rechaza valores inválidos en «Otro valor» (vacío, 0, negativo, centavos, > pendiente) y bloquea confirmar', () => {
      const component = open(1, { tip_amount: 11300 } as Partial<Order>);
      component.preview.set({
        items: [], subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0,
        tip_total: 11300, tip_already_refunded: 5000, tip_pending: 6300,
        tip_refund: 6300, tip_refundable: 6300, total_refund: 62800,
        is_full_refund: false, already_refunded: 61500, max_refundable: 62800,
      });
      component.selectTipMode('amount');

      for (const bad of ['', '0', '-500', '5000.5', '5000,50', '6301']) {
        component.onCustomTipChange(bad);
        expect(component.customTipError()).not.toBeNull();
        expect(component.canSubmit()).toBeFalse();
      }

      component.onCustomTipChange('6300');
      expect(component.customTipError()).toBeNull();
      expect(component.canSubmit()).toBeTrue();
    });

    describe('el paso 3 nunca queda sin salida cuando la cotización rechaza la propina', () => {
      const quote = (over: Partial<RefundCalculationResult> = {}): RefundCalculationResult => ({
        items: [], subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0,
        tip_total: 11300, tip_already_refunded: 0, tip_pending: 11300,
        tip_refund: 0, tip_refundable: 11300, total_refund: 56500,
        is_full_refund: false, already_refunded: 0, max_refundable: 124300,
        ...over,
      });
      const tipError = (message: string) =>
        Object.assign(new Error(message), { errorCode: 'REF_VALIDATE_001' });
      const sentDto = (call: number): CreateRefundRequest =>
        previewRefund.calls.argsFor(call)[1] as CreateRefundRequest;

      it('volver al paso 3 con «Otro valor» vacío cotiza sin propina y deja corregir el valor', () => {
        const component = open(1, { tip_amount: 11300 } as Partial<Order>);
        component.toggleSelectAll();
        component.preview.set(quote());
        component.selectTipMode('amount');
        component.currentStep.set(1);
        previewRefund.calls.reset();
        previewRefund.and.returnValue(of(quote()));

        component.nextStep();

        expect(previewRefund).toHaveBeenCalledTimes(1);
        expect(sentDto(0)).toEqual(
          jasmine.objectContaining({ tip_mode: 'none', include_tip: false }),
        );
        expect(sentDto(0).tip_amount).toBeUndefined();
        expect(component.previewError()).toBeNull();
        expect(component.preview()).not.toBeNull();
        expect(component.tipMode()).toBe('amount');
        expect(component.customTipError()).toContain('Escribe el valor');
        expect(component.canSubmit()).toBeFalse();

        // Se corrige sin cerrar la ventana.
        component.onCustomTipChange('5000');
        expect(component.customTipError()).toBeNull();
        expect(component.canSubmit()).toBeTrue();
        expect(component['buildDto']()).toEqual(
          jasmine.objectContaining({ tip_mode: 'amount', tip_amount: 5000 }),
        );
      });

      it('incluir el envío con un valor que ya no cabe recotiza sin propina y muestra el nuevo tope en el campo', () => {
        const component = open(1, { tip_amount: 11300 } as Partial<Order>);
        component.toggleSelectAll();
        component.preview.set(quote({ tip_refundable: 10000 }));
        component.selectTipMode('amount');
        component.onCustomTipChange('8000');
        expect(component.customTipError()).toBeNull();
        previewRefund.calls.reset();
        previewRefund.and.returnValues(
          throwError(() =>
            tipError('La propina a devolver ($8.000) supera el saldo pagado disponible ($2.000).'),
          ),
          of(quote({ shipping_refund: 8000, total_refund: 64500, tip_refundable: 2000 })),
        );

        component.toggleShipping();

        expect(previewRefund).toHaveBeenCalledTimes(2);
        expect(sentDto(0)).toEqual(
          jasmine.objectContaining({ include_shipping: true, tip_mode: 'amount', tip_amount: 8000 }),
        );
        expect(sentDto(1)).toEqual(
          jasmine.objectContaining({ include_shipping: true, tip_mode: 'none', include_tip: false }),
        );
        expect(sentDto(1).tip_amount).toBeUndefined();
        expect(component.previewError()).toBeNull();
        expect(component.isLoadingPreview()).toBeFalse();
        expect(component.tipRefundable()).toBe(2000);
        expect(component.customTipError()).toContain('saldo disponible');
        expect(component.canSubmit()).toBeFalse();

        component.onCustomTipChange('2000');
        expect(component.customTipError()).toBeNull();
        expect(component.effectiveTotalRefund()).toBe(66500);
        expect(component.canSubmit()).toBeTrue();
      });

      it('un error que no es de propina se muestra con su mensaje y no se reintenta', () => {
        const component = open(1, { tip_amount: 11300 } as Partial<Order>);
        component.toggleSelectAll();
        previewRefund.calls.reset();
        previewRefund.and.returnValue(
          throwError(() =>
            Object.assign(new Error('Orden #42 no encontrada'), {
              errorCode: 'REF_FIND_001',
            }),
          ),
        );

        component.loadPreview();

        expect(previewRefund).toHaveBeenCalledTimes(1);
        expect(component.previewError()).toBe('Orden #42 no encontrada');
        expect(component.isLoadingPreview()).toBeFalse();
      });
    });

    it('confirmar dentro del debounce de «Otro valor» no dispara una cotización extra', () => {
      jasmine.clock().install();
      try {
        const component = open(1, { tip_amount: 11300 } as Partial<Order>);
        component.toggleSelectAll();
        component.preview.set({
          items: [], subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0,
          tip_total: 11300, tip_already_refunded: 0, tip_pending: 11300,
          tip_refund: 11300, tip_refundable: 11300, total_refund: 67800,
          is_full_refund: false, already_refunded: 0, max_refundable: 124300,
        });
        component.reason.set('Producto equivocado');
        const createRefund = jasmine.createSpy('createRefund').and.returnValue(new Subject());
        (TestBed.inject(StoreOrdersService) as unknown as { createRefund: jasmine.Spy }).createRefund =
          createRefund;
        component.selectTipMode('amount');
        component.onCustomTipChange('5000');
        previewRefund.calls.reset();

        component.submitRefund();
        jasmine.clock().tick(400);

        expect(createRefund).toHaveBeenCalledTimes(1);
        expect(previewRefund).not.toHaveBeenCalled();
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('sin propina, la sección no aplica y el pedido no envía campos de propina', () => {
      const component = open(1);
      component.toggleSelectAll();
      expect(component.hasTip()).toBeFalse();
      const dto = component['buildDto']();
      expect('include_tip' in dto).toBeFalse();
      expect('tip_mode' in dto).toBeFalse();
      expect('tip_amount' in dto).toBeFalse();
    });

    it('vuelve a «Devolver completa» al abrir otro reembolso', () => {
      const component = open(1, { tip_amount: 5000 } as Partial<Order>);
      component.selectTipMode('none');
      fixture.componentRef.setInput('isOpen', false);
      fixture.detectChanges();
      open(1, { tip_amount: 5000 } as Partial<Order>);
      expect(component.tipMode()).toBe('full');
      expect(component.customTipRaw()).toBe('');
    });
  });

  describe('parseCustomTipInput', () => {
    it('valida enteros, positivos y topes de propina pendiente y saldo pagado', () => {
      expect(parseCustomTipInput('5000', 11300, 11300)).toEqual({ value: 5000, error: null });
      expect(parseCustomTipInput('0', 11300, 11300).error).toContain('mayor que cero');
      expect(parseCustomTipInput('-100', 11300, 11300).error).toContain('mayor que cero');
      expect(parseCustomTipInput('5000.5', 11300, 11300).error).toContain('pesos enteros');
      expect(parseCustomTipInput('12000', 11300, 11300).error).toContain('propina pendiente');
      expect(parseCustomTipInput('6000', 11300, 5000).error).toContain('saldo disponible');
    });
  });
});
