import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import {
  OrderRefundModalComponent,
  parseCustomTipInput,
} from './order-refund-modal.component';
import { StoreOrdersService } from '../../services/store-orders.service';
import { InventoryService } from '../../../inventory/services/inventory.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { pendingRefundTip } from '../../utils/order-refund-tip.util';
import type {
  CreateRefundRequest,
  Order,
  RefundCalculationResult,
  RefundRecord,
  ReturnOptions,
} from '../../interfaces/order.interface';

/** Lo que el servidor deja devolver de cada línea. */
const returnOptions = (lines: { id: number; quantity: number }[]): ReturnOptions => ({
  version: '0:0',
  is_open: true,
  lines: lines.map(({ id, quantity }) => ({
    order_item_id: id, available: quantity, returnable: quantity, decidable: quantity, held: quantity,
    pending_replacement: 0, is_delivered: true, replaceable: null, is_serialized: false,
    serials_per_unit: 0, sold_serials: [], available_serials: [],
  })),
});

/** Elige todo, devolver el dinero completo y que el producto vuelva a la venta. */
const refundAll = (component: OrderRefundModalComponent): void => {
  if (!component.allSelected()) component.toggleSelectAll();
  component.isPart.set(false);
  component.changeItems({ id: null, patch: { decision: 'refund', inventoryAction: 'restock' } });
};

describe('OrderRefundModalComponent — dinero y propina (QUI-1300)', () => {
  let fixture: ComponentFixture<OrderRefundModalComponent>;
  let refunds: Subject<RefundRecord[]>;
  let locations: Subject<{ data: { id: number; name: string; code: string; is_default: boolean }[] }>;
  let methods: Subject<{ methods: []; bank_accounts: [] }>;
  let previewRefund: jasmine.Spy;
  let options: Subject<ReturnOptions>;

  beforeEach(async () => {
    refunds = new Subject();
    options = new Subject();
    locations = new Subject();
    methods = new Subject();
    previewRefund = jasmine.createSpy('previewRefund').and.returnValue(new Subject());
    await TestBed.configureTestingModule({
      imports: [OrderRefundModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: {
          getOrderRefunds: jasmine.createSpy().and.returnValue(refunds),
          getReturnOptions: () => options,
          getAvailableRefundMethods: jasmine.createSpy().and.returnValue(methods),
          previewRefund,
        } },
        { provide: InventoryService, useValue: {
          getLocations: jasmine.createSpy().and.returnValue(locations),
        } },
        { provide: CurrencyFormatService, useValue: { format: (n: number) => `$ ${n}` } },
      ],
    }).overrideComponent(OrderRefundModalComponent, {
      set: { template: '', imports: [] },
    }).compileComponents();
    fixture = TestBed.createComponent(OrderRefundModalComponent);
  });

  afterEach(() => fixture.destroy());

  const component = () => fixture.componentInstance;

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
    options.next(returnOptions(component().order()!.order_items as never));
    methods.next({ methods: [], bank_accounts: [] });
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  it('nada viene marcado: ni la decisión ni qué pasa con el producto; sí la bodega de siempre', () => {
    const component = open(1);
    const [item] = component.refundItems();
    expect(item.isFiredDish).toBeTrue();
    expect(item.decision).toBeNull();
    expect(item.inventoryAction).toBeNull();
    expect(item.locationId).toBe(7);
    component.toggleSelectAll();
    component.currentStep.set(1);
    expect(component.canAdvance()).toBeFalse();
  });

  it('QUI-1287: si «Pago original» no está disponible, no queda elegido ni se envía', () => {
    const component = open(1);
    refundAll(component);
    methods.next({ methods: [
      { value: 'original_payment', label: 'Pago original', icon: 'rotate-ccw', available: false, reason_unavailable: 'Combina métodos' },
      { value: 'cash', label: 'Efectivo', icon: 'banknote', available: true },
    ], bank_accounts: [] } as never);
    expect(component.refundMethod()).toBe('cash');
    expect(component['buildDto']().refund_method).toBe('cash');
  });

  for (const [name, gateway_response, available, method] of [
    ['un abono en línea aprobado', { credit_payment_leg: true }, false, 'cash'],
    ['un pago de contado', {}, true, 'original_payment'],
  ] as const) {
    it(`QUI-1287: si falla la consulta de métodos con ${name}, «Pago original» ${available ? 'sigue' : 'no se ofrece'}`, () => {
      const component = open(1, { payments: [{ state: 'succeeded', amount: 50000, gateway_response }] } as never);
      methods.error(new Error('sin red'));
      expect(component.availableMethods().find((m) => m.value === 'original_payment')?.available).toBe(available);
      expect(component.refundMethod()).toBe(method);
    });
  }

  it('QUI-1376: si parte volvió con la ruta, pregunta cuántas y sin respuesta no deja reembolsar', () => {
    const component = open(1);
    refundAll(component);
    const line = { order_item_id: 1, quantity: 2, route_return: { min: 0, max: 2 } };
    component.preview.set({ items: [line], total_refund: 100 } as never);
    expect(component.canSubmit()).toBeFalse();
    expect(component['buildDto']().items[0].route_returned_quantity).toBeUndefined();

    component.setRouteReturn(1, '0');
    expect(component.canSubmit()).toBeTrue();
    expect(component['buildDto']().items[0].route_returned_quantity).toBe(0);

    // Con menos unidades la respuesta anterior ya no sirve.
    component.setRouteReturn(1, '2');
    const fewer = { ...line, quantity: 1, route_return: { min: 0, max: 1 } };
    component.preview.set({ items: [fewer], total_refund: 50 } as never);
    expect(component.canSubmit()).toBeFalse();
    expect(component.routeReturnOptions(fewer as never).map((o) => o.label)).toEqual(['No', 'Sí']);
  });

  it('QUI-1383: a crédito la respuesta cambia el dinero; sin dinero no deja reembolsar', () => {
    const component = open(1, { payment_form: '2' } as never);
    refundAll(component);
    const line = { order_item_id: 1, quantity: 2, route_return: { min: 0, max: 2 } };
    component.preview.set({ items: [line], total_refund: 0, debt_covered: 100 } as never);
    const load = spyOn(component, 'loadPreview');
    component.setRouteReturn(1, '2');
    expect(load).toHaveBeenCalledTimes(1);
    expect(component.canSubmit()).toBeFalse();

    component.setRouteReturn(1, '0');
    expect(load).toHaveBeenCalledTimes(2);
    component.preview.set({ items: [line], total_refund: 100, subtotal_refund: 100 } as never);
    expect(component.canSubmit()).toBeTrue();
  });

  it('envía reabastecer para todos los platos seleccionados de un reembolso múltiple', () => {
    const component = open(3);
    refundAll(component);
    const dto = component['buildDto']();
    expect(dto.items).toHaveSize(3);
    expect(dto.items.every((item) => item.inventory_action === 'restock')).toBeTrue();
  });

  it('cada producto puede tener su propia decisión', () => {
    const component = open(2);
    refundAll(component);
    component.setPerProduct(true);
    component.changeItems({ id: 1, patch: { inventoryAction: 'write_off' } });
    component.changeItems({ id: 2, patch: { decision: 'replace', inventoryAction: 'no_return' } });
    const { lines, money } = component['buildDecision']();
    expect(lines.map((line) => [line.decision, line.inventory_action])).toEqual([
      ['refund', 'write_off'], ['replace', 'no_return'],
    ]);
    expect(money?.refund_method).toBe('original_payment');
    // Solo se cotiza lo que devuelve dinero.
    expect(component['buildDto']().items.map((item) => item.order_item_id)).toEqual([1]);
  });

  it('al abrir otra devolución no queda nada marcado', () => {
    const component = open(1);
    refundAll(component);
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    open(2);
    expect(component.refundItems().map((item) => item.decision)).toEqual([null, null]);
    expect(component.isPart()).toBeNull();
    expect(component.selectedItems()).toHaveSize(0);
  });

  it('QUI-1368: releer la misma orden con la ventana abierta conserva productos, motivo, notas y paso', () => {
    const component = open(2);
    refundAll(component);
    component.reason.set('Plato frío');
    component.notes = 'Avisar al cliente';
    component.currentStep.set(1);
    component.isProcessing.set(true);
    fixture.componentRef.setInput('order', { ...component.order()! });
    fixture.detectChanges();
    expect(component.selectedItems()).toHaveSize(2);
    expect(component.reason()).toBe('Plato frío');
    expect(component.notes).toBe('Avisar al cliente');
    expect(component.currentStep()).toBe(1);
    expect(component.isProcessing()).toBeTrue();

    fixture.componentRef.setInput('order', { ...component.order()!, id: 43 });
    fixture.detectChanges();
    expect(component.reason()).toBe('');
    expect(component.currentStep()).toBe(0);
  });

  describe('QUI-1300 — propina completa, otro valor o ninguna', () => {
    it('con propina, «Devolver completa» viene elegida por defecto y envía tip_mode=full', () => {
      const component = open(1, { tip_amount: '11300.00' } as Partial<Order>);
      refundAll(component);
      expect(component.hasTip()).toBeTrue();
      expect(component.tipMode()).toBe('full');
      expect(component.tipTotal()).toBe(11300);
      expect(component.tipRefundable()).toBe(11300);
      expect(component['buildDto']().tip_mode).toBe('full');
      expect(component['buildDto']().include_tip).toBeTrue();
    });

    it('«Otro valor» de $5.000 actualiza el total en vivo, envía tip_mode=amount y avisa que quedan $6.300', () => {
      const component = open(1, { tip_amount: 11300 } as Partial<Order>);
      refundAll(component);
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
      refundAll(component);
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

    it('QUI-1359: al cambiar entre «Pago original» y otro método, el total por Wompi se cotiza otra vez', () => {
      const component = open(1);
      const quote = (total_refund: number, returns_whole_payment?: boolean) => ({
        items: [], subtotal_refund: total_refund, tax_refund: 0, shipping_refund: 0, total_refund,
        is_full_refund: true, already_refunded: 0, max_refundable: 18000, returns_whole_payment,
      } as RefundCalculationResult);
      component.refundMethod.set('original_payment');
      component.preview.set(quote(18000, true));
      previewRefund.calls.reset();
      previewRefund.and.returnValue(of(quote(17999.99, true)));
      component.selectRefundMethod('cash');
      expect((previewRefund.calls.argsFor(0)[1] as CreateRefundRequest).refund_method).toBe('cash');
      expect(component.effectiveTotalRefund()).toBe(17999.99);
      component.selectRefundMethod('bank_transfer');
      expect(previewRefund).toHaveBeenCalledTimes(1);

      // Una venta sin Wompi vale lo mismo por cualquier método.
      component.preview.set(quote(18000));
      component.selectRefundMethod('original_payment');
      expect(previewRefund).toHaveBeenCalledTimes(1);
    });

    it('QUI-1359: una cotización que llega tarde no pisa a la última ni al modal ya cerrado', () => {
      const component = open(1);
      const quote = (total_refund: number) => ({ items: [], total_refund } as unknown as RefundCalculationResult);
      const [first, second, third] = [1, 2, 3].map(() => new Subject<RefundCalculationResult>());
      previewRefund.and.returnValues(first, second, third);
      component.loadPreview();
      component.loadPreview();
      second.next(quote(200));
      first.next(quote(100));
      expect(component.preview()?.total_refund).toBe(200);
      expect(component.isLoadingPreview()).toBeFalse();

      component.loadPreview();
      component.onModalClosed();
      third.next(quote(300));
      expect(component.preview()).toBeNull();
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
        refundAll(component);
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
        refundAll(component);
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
        refundAll(component);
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
        refundAll(component);
        component.preview.set({
          items: [], subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0,
          tip_total: 11300, tip_already_refunded: 0, tip_pending: 11300,
          tip_refund: 11300, tip_refundable: 11300, total_refund: 67800,
          is_full_refund: false, already_refunded: 0, max_refundable: 124300,
        });
        component.reason.set('Producto equivocado');
        const createRefund = jasmine.createSpy('decideReturn').and.returnValue(new Subject());
        (TestBed.inject(StoreOrdersService) as unknown as { decideReturn: jasmine.Spy }).decideReturn =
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

    describe('QUI-1359 — respuesta de la pasarela', () => {
      const submit = (response: Observable<unknown>) => {
        const component = open(1);
        refundAll(component);
        component.preview.set({
          items: [], subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0,
          tip_total: 0, tip_already_refunded: 0, tip_pending: 0,
          tip_refund: 0, tip_refundable: 0, total_refund: 56500,
          is_full_refund: false, already_refunded: 0, max_refundable: 124300,
        });
        component.reason.set('Producto equivocado');
        (TestBed.inject(StoreOrdersService) as unknown as { decideReturn: jasmine.Spy }).decideReturn =
          jasmine.createSpy('decideReturn').and.returnValue(response);
        const submitted: Array<string | undefined> = [];
        component.refundSubmitted.subscribe((state) => submitted.push(state));
        const stale = jasmine.createSpy('orderStale');
        component.orderStale.subscribe(stale);
        component.submitRefund();
        return { component, submitted, stale };
      };

      it('avisa a la orden que la devolución quedó en proceso', () => {
        const { submitted, stale } = submit(of({ money_error: null, refunds: [{ state: 'processing' }] }));
        expect(submitted).toEqual(['processing']);
        expect(stale).not.toHaveBeenCalled();
      });

      it('avisa a la orden que el dinero salió pero los productos no volvieron', () => {
        const { submitted } = submit(
          of({
            money_error: null,
            refunds: [{ state: 'completed', gateway_response: { stock_pending: true } }],
          }),
        );
        expect(submitted).toEqual(['stock_pending']);
      });

      it('un rechazo deja el modal abierto con el motivo para reintentar', () => {
        const { component, submitted } = submit(
          throwError(() => new Error('La pasarela no aceptó la devolución. El pago sigue vigente.')),
        );
        expect(submitted).toEqual([]);
        expect(component.submitError()).toContain('El pago sigue vigente');
        expect(component.canSubmit()).toBeTrue();
      });

      it('avisa antes de enviar que «Pago original» solo devuelve el pago completo', () => {
        const { component } = submit(throwError(() => new Error('x')));
        component.preview.update((preview) => ({
          ...preview!,
          original_payment_block: { code: 'REFUND_GATEWAY_FULL_ONLY_001', message: 'Solo completa' },
        }));

        component.refundMethod.set('original_payment');
        expect(component.originalPaymentWarning()).toContain('solo sirve para devolver el pago completo');
        expect(component.canSubmit()).toBeFalse();

        // Con otro método no estorba.
        component.refundMethod.set('cash');
        expect(component.originalPaymentWarning()).toBeNull();
        expect(component.canSubmit()).toBeTrue();
      });

      it('si Wompi ya anuló un pago, por otro medio no deja enviar sin confirmarlo', () => {
        const { component } = submit(throwError(() => new Error('x')));
        component.preview.update((preview) => ({
          ...preview!, voided_payment: { amount: 56500, code: 'REFUND_PAYMENT_VOIDED_001', message: 'Ya devuelto' },
        }));
        component.selectRefundMethod('original_payment');
        expect(component.voidedPaymentWarning()).toBeNull();
        expect(component.canSubmit()).toBeTrue();

        component.selectRefundMethod('cash');
        expect(component.voidedPaymentWarning()?.amount).toBe(56500);
        expect(component.canSubmit()).toBeFalse();
        expect(component['buildDto']().confirm_voided_payment).toBeUndefined();
        component.voidedPaymentConfirmed.set(true);
        expect(component.canSubmit()).toBeTrue();
        expect(component['buildDto']().confirm_voided_payment).toBeTrue();

        // Cambiar de método exige confirmarlo otra vez.
        component.selectRefundMethod('bank_transfer');
        expect(component.canSubmit()).toBeFalse();
      });

      it('si el aviso de Wompi llegó después del resumen, vuelve a cotizar para pedir la confirmación', () => {
        previewRefund.calls.reset();
        const { component } = submit(
          throwError(() => Object.assign(new Error('Ya devuelto'), { errorCode: 'REFUND_PAYMENT_VOIDED_001' })),
        );
        expect(previewRefund).toHaveBeenCalledTimes(1);
        expect(component.submitError()).toContain('Ya devuelto');
      });

      it('tras un error, al cerrar pide recargar la orden una sola vez', () => {
        const { component, stale } = submit(
          throwError(() => new Error('No se pudo terminar de registrar en Vendix.')),
        );
        // Con el modal abierto no: recargar la orden borraría el motivo.
        expect(stale).not.toHaveBeenCalled();
        component.onModalClosed();
        component.onModalClosed();
        expect(stale).toHaveBeenCalledTimes(1);
      });
    });

    it('sin propina, la sección no aplica y el pedido no envía campos de propina', () => {
      const component = open(1);
      refundAll(component);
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

  describe('QUI-1300 M1 — reembolso solo de propina', () => {
    /** Orden de un plato (2 unidades) con propina; el primer reembolso devolvió todo con $5.000 de propina. */
    function openAllLinesRefunded(extra: Partial<Order> = { tip_amount: 11300 } as Partial<Order>): OrderRefundModalComponent {
      fixture.componentRef.setInput('order', {
        id: 42,
        ...extra,
        order_items: [{
          id: 1, product_name: 'Plato 1', quantity: 2, unit_price: 56500, total_price: 113000,
          products: { product_type: 'simple' },
        }],
      } as unknown as Order);
      fixture.componentRef.setInput('isOpen', true);
      fixture.detectChanges();
      locations.next({ data: [{ id: 7, name: 'Principal', code: 'MAIN', is_default: true }] });
      refunds.next([{
        id: 900, order_id: 42, state: 'completed', created_at: '2026-12-18T15:00:00Z',
        amount: 118000, subtotal_refund: 113000, tax_refund: 0, shipping_refund: 0,
        refund_items: [{ id: 1, order_item_id: 1, quantity: 2, refund_amount: 113000 }],
      } as RefundRecord]);
      options.next(returnOptions([{ id: 1, quantity: 0 }]));
      methods.next({ methods: [], bank_accounts: [] });
      fixture.detectChanges();
      return fixture.componentInstance;
    }

    const tipOnlyQuote = (over: Partial<RefundCalculationResult> = {}): RefundCalculationResult => ({
      items: [], subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
      tip_total: 11300, tip_already_refunded: 5000, tip_pending: 6300,
      tip_refund: 6300, tip_refundable: 6300, total_refund: 6300,
      is_full_refund: true, already_refunded: 118000, max_refundable: 6300,
      ...over,
    });

    it('con todos los productos devueltos y $6.300 de propina pendiente, deja avanzar sin productos', () => {
      const component = openAllLinesRefunded();
      expect(component.refundItems()).toHaveSize(0);
      expect(component.ledgerTipPending()).toBe(6300);
      expect(component.canRefundTipOnly()).toBeTrue();
      expect(component.canAdvance()).toBeFalse(); // falta la razón
      component.reason.set('Propina pendiente');
      expect(component.canAdvance()).toBeTrue();
    });

    it('«Siguiente» salta el inventario, cotiza sin productos con «Completa» y «Atrás» vuelve al paso 1', () => {
      const component = openAllLinesRefunded();
      component.reason.set('Propina pendiente');
      component.selectTipMode('none');
      previewRefund.calls.reset();
      previewRefund.and.returnValue(of(tipOnlyQuote()));

      component.nextStep();

      expect(component.currentStep()).toBe(2);
      expect(component.tipMode()).toBe('full');
      expect(previewRefund).toHaveBeenCalledTimes(1);
      const dto = previewRefund.calls.argsFor(0)[1] as CreateRefundRequest;
      expect(dto.items).toEqual([]);
      expect(dto).toEqual(jasmine.objectContaining({ tip_mode: 'full', include_tip: true }));
      expect(component.effectiveTotalRefund()).toBe(6300);
      expect(component.effectiveIsFullRefund()).toBeTrue();
      expect(component.canSubmit()).toBeTrue();

      component.prevStep();
      expect(component.currentStep()).toBe(0);
    });

    it('solo propina sin saldo pagado disponible ($0) no deja confirmar un reembolso vacío', () => {
      const component = openAllLinesRefunded();
      component.reason.set('Propina pendiente');
      previewRefund.and.returnValue(of(tipOnlyQuote({ tip_refund: 0, tip_refundable: 0, total_refund: 0, is_full_refund: false })));
      component.nextStep();
      expect(component.effectiveTipRefund()).toBe(0);
      expect(component.canSubmit()).toBeFalse();
    });

    it('una orden sin propina con todo devuelto sigue sin saldo (se ve igual que hoy)', () => {
      const component = openAllLinesRefunded({});
      component.reason.set('Sin saldo');
      expect(component.canRefundTipOnly()).toBeFalse();
      expect(component.canAdvance()).toBeFalse();
    });
  });

  describe('m5 — con retención, confirmar espera la cotización de la propina elegida', () => {
    it('cambiar a «Otro valor» bloquea confirmar hasta que llega la cotización con esa propina', () => {
      const component = open(1, { tip_amount: 11300 } as Partial<Order>);
      refundAll(component);
      component.preview.set({
        items: [], subtotal_refund: 56500, tax_refund: 0, shipping_refund: 0,
        tip_total: 11300, tip_already_refunded: 0, tip_pending: 11300,
        tip_refund: 11300, tip_refundable: 11300, total_refund: 67800,
        is_full_refund: false, already_refunded: 0, max_refundable: 124300,
        withholding_reversal: 1695, cash_refund: 66105,
      });
      expect(component.canSubmit()).toBeTrue();

      component.selectTipMode('amount');
      component.onCustomTipChange('5000');
      expect(component.canSubmit()).toBeFalse();

      component.preview.set({
        ...component.preview()!,
        tip_refund: 5000, total_refund: 61500, withholding_reversal: 1538, cash_refund: 59962,
      });
      expect(component.canSubmit()).toBeTrue();
      expect(component.effectiveCashRefund()).toBe(59962);
    });
  });

  describe('pendingRefundTip', () => {
    it('resta la propina de los reembolsos completados o en curso, en centavos', () => {
      const row = (state: string, amount: number | string, subtotal: number | string) => ({
        state,
        amount,
        subtotal_refund: subtotal,
        tax_refund: 0,
        shipping_refund: 0,
        refund_items: [{ id: 1 }],
      });
      expect(pendingRefundTip(11300, [])).toBe(11300);
      expect(pendingRefundTip('11300.00', [row('completed', '118000.00', '113000.00')])).toBe(6300);
      expect(pendingRefundTip(11300, [row('completed', 61500, 56500), row('processing', 59500, 56500)])).toBe(3300);
      expect(pendingRefundTip(11300, [row('failed', 67800, 56500), row('cancelled', 67800, 56500)])).toBe(11300);
      expect(pendingRefundTip(11300, [row('completed', 124300, 113000)])).toBe(0);
      expect(pendingRefundTip(null, [row('completed', 118000, 113000)])).toBe(0);
    });

    it('MINOR-1: ignora reembolsos directos del pago pero sí descuenta reembolsos solo de propina', () => {
      const directPayment = {
        state: 'completed',
        amount: 50000,
        subtotal_refund: 0,
        tax_refund: 0,
        shipping_refund: 0,
        refund_items: [],
      };
      const tipOnly = {
        state: 'completed',
        amount: 5000,
        subtotal_refund: 0,
        tax_refund: 0,
        shipping_refund: 0,
        refund_items: [],
      };
      expect(pendingRefundTip(11300, [directPayment])).toBe(11300);
      expect(pendingRefundTip(11300, [tipOnly])).toBe(6300);
      expect(pendingRefundTip(11300, [directPayment, tipOnly])).toBe(6300);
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

/**
 * QUI-1300 — plantilla real del modal (las pruebas de arriba corren sin
 * plantilla). Cubre lo que ve la persona: el aviso de «solo queda propina» y
 * el campo «Otro valor» con el input de moneda compartido (m1).
 */
describe('OrderRefundModalComponent — plantilla real (QUI-1300)', () => {
  let fixture: ComponentFixture<OrderRefundModalComponent>;
  let previewRefund: jasmine.Spy;
  // Respuestas asíncronas, como el HTTP real: con `of(...)` la carga correría
  // dentro del `effect` de apertura y lo volvería a disparar sin fin.
  let refunds: Subject<RefundRecord[]>;
  let options: Subject<ReturnOptions>;
  let methods: Subject<unknown>;
  let locations: Subject<unknown>;

  beforeEach(async () => {
    previewRefund = jasmine.createSpy('previewRefund');
    refunds = new Subject<RefundRecord[]>();
    options = new Subject<ReturnOptions>();
    methods = new Subject<unknown>();
    locations = new Subject<unknown>();
    await TestBed.configureTestingModule({
      imports: [OrderRefundModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: StoreOrdersService, useValue: {
          getOrderRefunds: () => refunds,
          getReturnOptions: () => options,
          getAvailableRefundMethods: () => methods,
          previewRefund,
        } },
        { provide: InventoryService, useValue: { getLocations: () => locations } },
        // Formato de la tienda: punto de miles y coma decimal (pesos colombianos).
        { provide: CurrencyFormatService, useValue: {
          loadCurrency: () => undefined,
          format: (value: number) => `$${Number(value).toLocaleString('es-CO')}`,
          currencyFormatStyle: signal('dot_comma'),
          currencyDecimals: signal(0),
        } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(OrderRefundModalComponent);
    document.body.appendChild(fixture.nativeElement);
  });

  afterEach(() => {
    fixture.destroy();
    fixture.nativeElement.remove();
  });

  async function openTipped(): Promise<OrderRefundModalComponent> {
    fixture.componentRef.setInput('order', {
      id: 42, tip_amount: 11300,
      order_items: [{
        id: 1, product_name: 'Almuerzo', quantity: 2, unit_price: 56500, total_price: 113000,
        products: { product_type: 'simple' },
      }],
    } as unknown as Order);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    locations.next({ data: [] });
    refunds.next([{
      id: 900, order_id: 42, state: 'completed', created_at: '2026-12-18T15:00:00Z',
      amount: 118000, subtotal_refund: 113000, tax_refund: 0, shipping_refund: 0,
      refund_items: [{ id: 1, order_item_id: 1, quantity: 2, refund_amount: 113000 }],
    } as RefundRecord]);
    options.next(returnOptions([{ id: 1, quantity: 0 }]));
    methods.next({ methods: [
      { value: 'cash', label: 'Efectivo', icon: 'banknote', available: true },
    ], bank_accounts: [] });
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.componentInstance;
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('M1: con los productos ya devueltos muestra la propina pendiente y la razón en vez de «Sin saldo reembolsable»', async () => {
    await openTipped();
    expect(text()).toContain('Solo queda propina por devolver');
    expect(text()).toContain('$6.300');
    expect(text()).not.toContain('Sin saldo reembolsable');
    expect((fixture.nativeElement as HTMLElement).querySelector('app-textarea')).not.toBeNull();
  });

  it('M1 + m1: en el resumen solo de propina no ofrece «No devolver» y «5.000» en «Otro valor» son $5.000', async () => {
    const component = await openTipped();
    previewRefund.and.returnValue(of({
      items: [], subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
      tip_total: 11300, tip_already_refunded: 5000, tip_pending: 6300,
      tip_refund: 6300, tip_refundable: 6300, total_refund: 6300,
      is_full_refund: true, already_refunded: 118000, max_refundable: 6300,
    } as RefundCalculationResult));
    component.reason.set('Propina pendiente');
    component.nextStep();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(component.currentStep()).toBe(2);
    expect(text()).toContain('Reembolso solo de propina');
    expect(text()).not.toContain('No devolver propina');
    expect(text()).not.toContain('Incluir envío proporcional');

    component.selectTipMode('amount');
    fixture.detectChanges();
    await fixture.whenStable();
    const input = (fixture.nativeElement as HTMLElement).querySelector('app-input input') as HTMLInputElement;
    expect(input).withContext('«Otro valor» usa el input de moneda compartido').not.toBeNull();
    input.value = '5.000';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    expect(component.customTipRaw()).toBe('5000');
    expect(component.customTipError()).toBeNull();
    expect(component.effectiveTipRefund()).toBe(5000);

    input.value = '5.000,50';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(component.customTipError()).toContain('pesos enteros');
  });

  it('QUI-1359: el resumen muestra el aviso al elegir «Pago original» con una parte de la venta', async () => {
    const component = await openTipped();
    previewRefund.and.returnValue(of({
      items: [], subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
      tip_total: 11300, tip_already_refunded: 5000, tip_pending: 6300,
      tip_refund: 6300, tip_refundable: 6300, total_refund: 6300,
      is_full_refund: true, already_refunded: 118000, max_refundable: 6300,
      original_payment_block: { code: 'REFUND_GATEWAY_FULL_ONLY_001', message: 'Solo completa' },
    } as RefundCalculationResult));
    component.reason.set('Propina pendiente');
    component.nextStep();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(text()).not.toContain('solo sirve para devolver el pago completo');

    component.refundMethod.set('original_payment');
    fixture.detectChanges();
    expect(text()).toContain('solo sirve para devolver el pago completo');
  });

  it('QUI-1359: el resumen muestra el pago ya anulado y la casilla para confirmarlo', async () => {
    const component = await openTipped();
    previewRefund.and.returnValue(of({
      items: [], subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
      tip_total: 11300, tip_already_refunded: 5000, tip_pending: 6300,
      tip_refund: 6300, tip_refundable: 6300, total_refund: 6300,
      is_full_refund: true, already_refunded: 118000, max_refundable: 6300,
      voided_payment: { amount: 124300, code: 'REFUND_PAYMENT_VOIDED_001', message: 'Puede recibir el dinero dos veces.' },
    } as RefundCalculationResult));
    component.reason.set('Propina pendiente');
    component.refundMethod.set('cash');
    component.nextStep();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(text()).toContain('Pago ya devuelto por Wompi');
    expect(component.canSubmit()).toBeFalse();
    (fixture.nativeElement as HTMLElement).ownerDocument
      .querySelector<HTMLInputElement>('[data-testid="refund-voided-payment-confirm"]')!.click();
    expect(component.canSubmit()).toBeTrue();
  });
});
