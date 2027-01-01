import { of, Subject } from 'rxjs';
import { signal } from '@angular/core';
import {
  PosPaymentStepComponent,
  isAdoptedOrEditedOrder,
} from './pos-payment-step.component';
import { PosPaymentService } from '../../../services/pos-payment.service';
import { isOnscreenKeypadEnabled } from '../../../../../../../core/utils/onscreen-keypad.util';

describe('PosPaymentStepComponent — cobro de una sola sección (S9: un toque en «Cobrar»)', () => {
  const makeStep = (canSubmit: boolean) => {
    const collector = {
      canSubmit: () => canSubmit,
      flashValidation: jasmine.createSpy('flashValidation'),
      triggerSubmit: jasmine.createSpy('triggerSubmit'),
    };
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      cartService: { couponBlocksCharge: () => false },
      sellerCode: { ready: () => true, payload: () => ({}) },
      collector: () => collector,
    });
    return { step, collector };
  };

  it('with a valid cobro the footer driver does NOT swallow the click: it returns false so the shell charges right away', () => {
    const { step, collector } = makeStep(true);
    expect(step.advanceSubStepOrConfirm()).toBeFalse();
    // Second press moments later (no 450 ms in-flight window any more) behaves the same.
    expect(step.advanceSubStepOrConfirm()).toBeFalse();
    expect(collector.flashValidation).not.toHaveBeenCalled();
  });

  it('with a closed gate it names what is missing and keeps the cashier in the cobro', () => {
    const { step, collector } = makeStep(false);
    expect(step.advanceSubStepOrConfirm()).toBeTrue();
    expect(collector.flashValidation).toHaveBeenCalledTimes(1);
  });

  it('requestSubmit charges through the collector on the first call', () => {
    const { step, collector } = makeStep(true);
    step.requestSubmit();
    expect(collector.triggerSubmit).toHaveBeenCalledTimes(1);
  });

  it('requestSubmit with a closed gate flashes the missing data instead of submitting', () => {
    const { step, collector } = makeStep(false);
    step.requestSubmit();
    expect(collector.triggerSubmit).not.toHaveBeenCalled();
    expect(collector.flashValidation).toHaveBeenCalledTimes(1);
  });

  it('the double-submit protection is processing(): a second submit while charging is ignored', () => {
    const charge = jasmine.createSpy('charge');
    const step = {
      processing: signal(true),
      cartState: () => ({ summary: { total: 1000 }, customer: null }),
      paymentService: { processSaleWithPayment: charge },
    };
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step as any, {
      mode: 'contado',
      method: { id: '1', type: 'cash' },
    } as any);
    expect(charge).not.toHaveBeenCalled();
  });

  it('the sub-wizard no longer exists: nothing pending and no previous sub-step', () => {
    const step = Object.create(PosPaymentStepComponent.prototype);
    expect(step.attemptPrevSubStep()).toBeFalse();
  });
});

describe('PosPaymentStepComponent — S7 abono (confirmación y envío)', () => {
  const originalRegister = localStorage.getItem('pos_register_id');
  beforeAll(() => localStorage.setItem('pos_register_id', 'TEST-POS'));
  afterAll(() => {
    if (originalRegister === null) localStorage.removeItem('pos_register_id');
    else localStorage.setItem('pos_register_id', originalRegister);
  });

  const makeStep = (overrides: Record<string, unknown> = {}) => {
    const charge = jasmine.createSpy('charge').and.returnValue(of({
      success: true,
      order: { id: 9, payment_status: 'pending', is_partial: true, amount_paid: 400 },
      payment: { id: 1 },
    }));
    const completed = jasmine.createSpy('completed');
    const step: any = {
      cartState: () => ({ summary: { total: 1000 }, customer: null, items: [] }),
      cartService: { couponBlocksCharge: () => false },
      sellerCode: { ready: () => true, payload: () => ({}) },
      settingsFacade: { tipPolicy: () => ({ manualEnabled: false, suggested: null }), pos: () => null },
      authFacade: { isRestaurant: () => false },
      autoExecute: () => true,
      checkoutIntent: () => 'pickup',
      reservationContext: () => null,
      collector: () => ({ effectiveTotal: () => 1000 }),
      effectiveAmount: () => 1000,
      collectSerialsBeforeCharge: () => false,
      needsImmediateSerialCapture: () => false,
      cartWithConfirmedSerials: () => ({ summary: { total: 1000 }, customer: null, items: [] }),
      gateStationDeposit: () => false,
      isAlias: () => false,
      isAnonymous: () => true,
      isWithinBusinessHours: () => true,
      processing: signal(false),
      submittedWompiSubMethod: { set: jasmine.createSpy('submethod') },
      editingOrderId: () => null,
      paymentService: { processSaleWithPayment: charge },
      toastService: { warning: jasmine.createSpy('w'), info: jasmine.createSpy('i'), show: jasmine.createSpy('show'), error: jasmine.createSpy('e') },
      paymentCompleted: { emit: completed },
      resolveTicketPayments: () => undefined,
      announceStationDeposits: () => {},
      resolveChargeRoute: () => ({ route: 'pos_payments', immediateSerials: false, walletMultiInExistingOrder: false }),
      destroyRef: { onDestroy: () => {} },
      sessionId: () => null,
      tableId: () => null,
      deliveryType: () => null,
      takeawayOrder: () => false,
      fulfillment: () => 'entrega',
      partialDialogOpen: signal(false),
      partialTotal: signal(0),
      partialPaid: signal(0),
      pendingPartialSubmit: null,
      cashRegisterEnabled: () => false,
      autoCreateDefaultRegister: () => true,
      printAfterLeaving: (PosPaymentStepComponent.prototype as any).printAfterLeaving,
      saleTicket: { recoverLostCharge: () => <T>(charge$: T) => charge$ },
      ...overrides,
    };
    return { step, charge, completed };
  };

  const partialSubmit = () => ({
    mode: 'contado',
    method: { id: '1', type: 'cash', name: 'Efectivo' },
    partial: true,
    paidAmount: 400,
    legs: [{ storePaymentMethodId: 1, methodType: 'cash', amount: 400, amountReceived: 400 }],
  }) as any;

  it('an abono opens the confirmation dialog with Total / Abono / Saldo and does not charge yet', () => {
    const { step, charge } = makeStep();
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, partialSubmit());
    expect(step.partialDialogOpen()).toBeTrue();
    expect(step.partialTotal()).toBe(1000);
    expect(step.partialPaid()).toBe(400);
    expect(charge).not.toHaveBeenCalled();
  });

  it('«Verificar pago» closes the dialog without charging', () => {
    const { step, charge } = makeStep();
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, partialSubmit());
    PosPaymentStepComponent.prototype.onPartialVerify.call(step);
    expect(step.partialDialogOpen()).toBeFalse();
    expect(charge).not.toHaveBeenCalled();
  });

  it('«Crear orden abonada» sends is_partial_payment with the payments[] legs', () => {
    const { step, charge, completed } = makeStep();
    step.onCollectorSubmit = (s: unknown, confirmed?: boolean) =>
      PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, s as any, confirmed);
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, partialSubmit());
    PosPaymentStepComponent.prototype.onPartialConfirm.call(step);
    expect(charge).toHaveBeenCalledTimes(1);
    const request = charge.calls.mostRecent().args[1];
    expect(request.is_partial_payment).toBeTrue();
    expect(request.payments).toEqual([
      { store_payment_method_id: 1, amount: 400, amount_received: 400 },
    ]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.calls.mostRecent().args[0].order.is_partial).toBeTrue();
  });

  it('a reservation cart skips the abono dialog (a deposit below the total is expected)', () => {
    const { step, charge } = makeStep({ reservationContext: () => ({ hasBooking: true }) });
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, partialSubmit());
    expect(step.partialDialogOpen()).toBeFalse();
    expect(charge).toHaveBeenCalledTimes(1);
  });

  describe('mesa comprobada justo antes de cobrar', () => {
    const sale = { mode: 'contado', method: { id: '1', type: 'cash' } } as any;
    const submit = (step: any): void => PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, sale);

    it('no cobra hasta saber que está libre, y un segundo toque no cobra dos veces', () => {
      const free = new Subject<void>();
      const ensureTableIsFree = jasmine.createSpy('ensure').and.returnValue(free);
      const { step, charge } = makeStep({ tableId: () => 7, integration: { ensureTableIsFree } });
      submit(step);
      submit(step);
      expect(ensureTableIsFree).toHaveBeenCalledOnceWith(7, null);
      expect(charge).not.toHaveBeenCalled();
      free.next();
      expect(charge).toHaveBeenCalledTimes(1);
      expect(charge.calls.mostRecent().args[4]).toBe(7);
    });

    it('si ya tiene una cuenta, no cobra, lo dice y deja volver a intentar', () => {
      const taken = new Subject<void>();
      const { step, charge, completed } = makeStep({
        tableId: () => 7,
        integration: { ensureTableIsFree: () => taken },
        handleStationDepositRejection: () => {},
      });
      submit(step);
      taken.error(new Error('Mesa 7 ya tiene una cuenta abierta.'));
      expect(charge).not.toHaveBeenCalled();
      expect(completed).not.toHaveBeenCalled();
      expect(step.processing()).toBeFalse();
      expect(step.toastService.show).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ variant: 'error', description: 'Mesa 7 ya tiene una cuenta abierta.' }),
      );
    });

    it('la cuenta propia de la mesa, sin mesa o con la orden ya guardada: cobra como siempre', () => {
      const ensureTableIsFree = jasmine.createSpy('ensure');
      const integration = { ensureTableIsFree };
      for (const extra of [{ tableId: () => 7, sessionId: () => 3 }, { tableId: () => null }]) {
        const { step, charge } = makeStep({ ...extra, integration });
        submit(step);
        expect(charge).toHaveBeenCalledTimes(1);
      }
      const flowPayOrder = jasmine.createSpy('flowPay').and.returnValue(of({ success: true, order: { id: 5 } }));
      const { step } = makeStep({
        tableId: () => 7, integration, editingOrderId: () => 5, ordersService: { flowPayOrder },
        paymentService: { whenOrderSaved: (_cart: unknown, _id: unknown, pay: () => unknown) => pay() },
        resolveChargeRoute: () => ({ route: 'flow_pay', immediateSerials: false, walletMultiInExistingOrder: false }),
      });
      submit(step);
      expect(flowPayOrder).toHaveBeenCalledTimes(1);
      expect(ensureTableIsFree).not.toHaveBeenCalled();
    });
  });

  it('salir con el cobro de una orden guardada en curso no pierde el ticket', () => {
    const leave = (editingId: number | null, response: object, linkedOrderId?: number, immediateSerials = false) => {
      const response$ = new Subject<object>();
      const onDestroy: Array<() => void> = [];
      const destroyRef = {
        destroyed: false,
        onDestroy: (callback: () => void) => {
          onDestroy.push(callback);
          return () => undefined;
        },
      };
      const saleTicket = jasmine.createSpyObj('saleTicket', ['afterCharge', 'trackPending', 'trackTransfer', 'recoverLostCharge']);
      saleTicket.recoverLostCharge.and.returnValue(<T>(charge$: T) => charge$);
      const { step, completed } = makeStep({
        destroyRef, saleTicket, editingOrderId: () => editingId,
        ordersService: { flowPayOrder: () => response$ },
        paymentService: {
          whenOrderSaved: (_cart: unknown, _id: unknown, run: () => unknown) => run(),
          processSaleWithPayment: () => response$,
        },
        cartWithConfirmedSerials: () => ({ summary: { total: 1000 }, customer: null, items: [], linkedOrderId }),
        resolveChargeRoute: () => ({
          route: editingId == null ? 'pos_payments' : 'flow_pay', immediateSerials, walletMultiInExistingOrder: false,
        }),
      });
      PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, {
        mode: 'contado', method: { id: '1', type: 'cash' },
      } as any);
      destroyRef.destroyed = true;
      onDestroy.forEach((callback) => callback());
      response$.next(response);
      expect(completed).not.toHaveBeenCalled();
      return saleTicket;
    };

    expect(leave(5, { success: true, payment: { id: 8 } }).afterCharge).toHaveBeenCalledOnceWith(5, { invoicesNow: false });
    const online = leave(5, { success: true, payment: { id: 8 }, nextAction: { type: 'await' } });
    expect(online.trackPending).toHaveBeenCalledOnceWith(5, 8);
    expect(online.afterCharge).not.toHaveBeenCalled();
    const transfer = { success: true, payment: { id: 9 }, awaiting_transfer: true };
    expect(leave(5, transfer).trackTransfer).toHaveBeenCalledOnceWith(5, transfer);
    expect(leave(5, { success: false }).afterCharge).not.toHaveBeenCalled();
    // Orden adoptada: el carrito solo conserva `linkedOrderId`.
    const adopted = leave(null, { success: true }, 6);
    expect(adopted.afterCharge).toHaveBeenCalledOnceWith(6, { invoicesNow: false });
    // Si se pierde la respuesta, su ticket también sale.
    expect(adopted.recoverLostCharge).toHaveBeenCalledOnceWith(6, { invoicesNow: false });
    // Con seriales sí entra como venta del POS, que factura al cobrar.
    expect(leave(null, { success: true }, 6, true).afterCharge).toHaveBeenCalledOnceWith(6, { invoicesNow: true });
  });

  it('V12: con el cupón recalculándose no cobra; con el descuento al día sí', () => {
    let blocked = true;
    const { step, charge } = makeStep({ cartService: { couponBlocksCharge: () => blocked } });
    const sale = { mode: 'contado', method: { id: '1', type: 'cash' } } as any;
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, sale);
    expect(charge).not.toHaveBeenCalled();
    blocked = false;
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, sale);
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it('a normal exact-total sale charges directly with no abono flag', () => {
    const { step, charge } = makeStep();
    PosPaymentStepComponent.prototype.onCollectorSubmit.call(step, {
      mode: 'contado',
      method: { id: '1', type: 'cash' },
    } as any);
    expect(step.partialDialogOpen()).toBeFalse();
    expect(charge).toHaveBeenCalledTimes(1);
    expect('is_partial_payment' in charge.calls.mostRecent().args[1]).toBeFalse();
  });
});

describe('isAdoptedOrEditedOrder (abono guard)', () => {
  it('blocks an abono for an edited or adopted order, even with a reservation', () => {
    expect(isAdoptedOrEditedOrder(57, null)).toBeTrue();
    expect(isAdoptedOrEditedOrder(null, 41)).toBeTrue();
  });

  it('allows a fresh cart', () => {
    expect(isAdoptedOrEditedOrder(null, null)).toBeFalse();
    expect(isAdoptedOrEditedOrder(undefined, undefined)).toBeFalse();
  });
});

describe('isOnscreenKeypadEnabled (touch keypad default)', () => {
  it('keeps the keypad for a store that never saved the setting', () => {
    expect(isOnscreenKeypadEnabled({})).toBeTrue();
    expect(isOnscreenKeypadEnabled(null)).toBeTrue();
    expect(isOnscreenKeypadEnabled(undefined)).toBeTrue();
  });

  it('shows it when enabled and hides it only when explicitly turned off', () => {
    expect(isOnscreenKeypadEnabled({ show_onscreen_keypad: true })).toBeTrue();
    expect(isOnscreenKeypadEnabled({ show_onscreen_keypad: false })).toBeFalse();
  });
});

describe('PosPaymentStepComponent — B.5 cleaning warning', () => {
  const originalRegister = localStorage.getItem('pos_register_id');

  afterAll(() => {
    if (originalRegister === null) localStorage.removeItem('pos_register_id');
    else localStorage.setItem('pos_register_id', originalRegister);
  });

  for (const scenario of [
    { status: 'cleaning', paymentStatus: 'succeeded', warning: true },
    { status: 'available', paymentStatus: 'succeeded', warning: false },
    { status: 'occupied', paymentStatus: 'succeeded', warning: false },
    { status: undefined, paymentStatus: 'succeeded', warning: false },
    { status: 'cleaning', paymentStatus: 'pending', warning: false },
  ]) {
    it(`warns=${scenario.warning} for ${scenario.status ?? 'reused'} / ${scenario.paymentStatus}`, () => {
      localStorage.setItem('pos_register_id', 'TEST-POS');
      const warning = jasmine.createSpy('warning');
      const completed = jasmine.createSpy('completed');
      const charge = jasmine.createSpy('charge').and.returnValue(of({
        success: true,
        order: { id: 1124, payment_status: scenario.paymentStatus },
        payment: { id: 820 },
        previous_table_status: scenario.status,
      }));
      const step = {
        cartService: { couponBlocksCharge: () => false },
        sellerCode: { ready: () => true, payload: () => ({}) },
        cartState: () => ({ summary: { total: 1000 }, customer: null }),
        authFacade: { isRestaurant: () => false },
        settingsFacade: { tipPolicy: () => ({ manualEnabled: false, suggested: null }), pos: () => null, settings: () => null },
        gateStationDeposit: () => false,
        reservationContext: () => null,
        announceStationDeposits: () => {},
        resolveChargeRoute: () => ({ route: 'pos_payments', immediateSerials: false, walletMultiInExistingOrder: false }),
        autoExecute: () => true,
        checkoutIntent: () => 'pickup',
        collectSerialsBeforeCharge: () => false,
        needsImmediateSerialCapture: () => false,
        cartWithConfirmedSerials: () => ({ summary: { total: 1000 }, customer: null, items: [] }),
        isAlias: () => false,
        isAnonymous: () => true,
        isWithinBusinessHours: () => true,
        processing: signal(false),
        submittedWompiSubMethod: { set: jasmine.createSpy('submethod') },
        editingOrderId: () => null,
        paymentService: { processSaleWithPayment: charge },
        toastService: { warning, info: jasmine.createSpy('info'), show: jasmine.createSpy('show') },
        paymentCompleted: { emit: completed },
        resolveTicketPayments: () => undefined,
        destroyRef: { onDestroy: () => {} },
        sessionId: () => null,
        tableId: () => 4,
        integration: { ensureTableIsFree: () => of(undefined) },
        deliveryType: () => null,
        takeawayOrder: () => false,
        fulfillment: () => 'mesa',
      };

      PosPaymentStepComponent.prototype.onCollectorSubmit.call(step as any, {
        mode: 'contado',
        method: { id: '1', type: 'cash' },
      } as any);

      expect(charge).toHaveBeenCalledTimes(1);
      expect(completed).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledTimes(scenario.warning ? 1 : 0);
    });
  }
});

describe('PosPaymentStepComponent — E.1 serial capture before immediate charge', () => {
  const item = {
    id: 'line-1', product: { id: '77', name: 'Teléfono', requires_serial_numbers: true },
    quantity: 2, variant_id: null,
  };
  const makeStep = () => {
    const charge = jasmine.createSpy('charge').and.returnValue(of({
      success: true, order: { id: 88, payment_status: 'succeeded' },
    }));
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      cartService: { couponBlocksCharge: () => false },
      sellerCode: { ready: () => true, payload: () => ({}) },
      cartState: () => ({ items: [item], customer: { id: 1 }, summary: { total: 100 } }),
      autoExecute: () => true, checkoutIntent: () => 'pickup', fulfillment: () => 'entrega',
      tableId: () => null, sessionId: () => null, editingOrderId: () => null,
      deliveryType: () => null,
      authFacade: { isRestaurant: () => false },
      settingsFacade: { tipPolicy: () => ({ manualEnabled: false, suggested: null }), pos: () => null, settings: () => null },
      stationDeposits: new Map(), stationDepositSignatures: new Map(),
      resolveTicketPayments: () => undefined, announceStationDeposits: () => {},
      cashRegisterService: { getActiveSessionSnapshot: () => null },
      serialNumbersService: { listAvailable: () => of([]) },
      serialChoices: new Map(), serialQueue: [], pendingSerialSubmit: null,
      serialModalOpen: signal(false), serialModalProductName: signal(''),
      serialModalQuantity: signal(1), serialModalOptions: signal([]), serialModalLoading: signal(false),
      toastService: { error: jasmine.createSpy('error'), show: jasmine.createSpy('show') },
      isAlias: () => false, isAnonymous: () => false, isWithinBusinessHours: () => true,
      cashRegisterEnabled: () => false, autoCreateDefaultRegister: () => true,
      processing: signal(false), submittedWompiSubMethod: signal(null),
      paymentService: { processSaleWithPayment: charge },
      paymentCompleted: { emit: jasmine.createSpy('emit') },
      takeawayOrder: () => true, destroyRef: { onDestroy: () => {} },
    });
    return { step, charge };
  };

  it('opens the existing serial modal and only charges after exactly two serials', () => {
    const oldRegister = localStorage.getItem('pos_register_id');
    localStorage.setItem('pos_register_id', 'TEST-POS');
    try {
      const { step, charge } = makeStep();
      const submit = { mode: 'contado', method: { id: '1', type: 'cash' } } as any;
      step.onCollectorSubmit(submit);
      expect(step.serialModalOpen()).toBeTrue();
      expect(step.serialModalQuantity()).toBe(2);
      expect(charge).not.toHaveBeenCalled();
      step.onSerialConfirmed({ serialIds: [1], freeTextSerials: [] });
      expect(charge).not.toHaveBeenCalled();
      step.onSerialConfirmed({ serialIds: [1], freeTextSerials: ['IMEI-2'] });
      expect(charge).toHaveBeenCalledTimes(1);
      expect(charge.calls.mostRecent().args[0].items[0]).toEqual(jasmine.objectContaining({
        serial_ids: [1], serial_numbers: ['IMEI-2'],
      }));
    } finally {
      if (oldRegister == null) localStorage.removeItem('pos_register_id');
      else localStorage.setItem('pos_register_id', oldRegister);
    }
  });

  it('canceling serial capture never charges', () => {
    const { step, charge } = makeStep();
    step.onCollectorSubmit({ mode: 'contado', method: { id: '1', type: 'cash' } } as any);
    step.onSerialCancelled();
    expect(step.serialModalOpen()).toBeFalse();
    expect(charge).not.toHaveBeenCalled();
  });

  it('asks for stock units rather than package count', () => {
    const { step, charge } = makeStep();
    step.cartState = () => ({
      items: [{ ...item, units_per_package: 6 }],
      customer: { id: 1 }, summary: { total: 100 },
    });
    step.onCollectorSubmit({ mode: 'contado', method: { id: '1', type: 'cash' } } as any);
    expect(step.serialModalQuantity()).toBe(12);
    expect(charge).not.toHaveBeenCalled();
  });

  for (const submit of [
    { mode: 'credito' },
    { mode: 'contado', method: { id: '2', type: 'wompi' } },
    { mode: 'contado', method: { id: '3', type: 'wallet' } },
  ]) {
    it(`explains why ${submit.mode}/${submit.method?.type ?? 'credit'} cannot instantly deliver a serial`, () => {
      const { step, charge } = makeStep();
      step.onCollectorSubmit(submit as any);
      expect(step.toastService.error).toHaveBeenCalledWith(jasmine.stringMatching('pago inmediato'));
      expect(step.serialModalOpen()).toBeFalse();
      expect(charge).not.toHaveBeenCalled();
    });
  }
});

describe('PosPaymentStepComponent — tip contract', () => {
  const originalRegister = localStorage.getItem('pos_register_id');
  afterAll(() => {
    if (originalRegister == null) localStorage.removeItem('pos_register_id');
    else localStorage.setItem('pos_register_id', originalRegister);
  });

  const makeStep = (editingOrderId: number | null = null, savedOrder: object = {}) => {
    const charge = jasmine.createSpy('charge').and.returnValue(of({
      success: true, order: { id: 42 }, payment: { id: 77 },
    }));
    const flowPayOrder = jasmine.createSpy('flowPayOrder').and.returnValue(of({
      order: { id: 42, state: 'paid' }, payment: { id: 77 },
    }));
    const digital = jasmine.createSpy('processExistingDigitalTip').and.returnValue(of({
      success: true, order: { id: 42 }, payment: { id: 77, state: 'succeeded' },
    }));
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      cartService: { couponBlocksCharge: () => false },
      sellerCode: { ready: () => true, payload: () => ({}) },
      cartState: () => ({ items: [], customer: null, summary: { total: 1000 } }),
      cartWithConfirmedSerials: () => ({ items: [], customer: null, summary: { total: 1000 } }),
      authFacade: { isRestaurant: () => true },
      settingsFacade: { tipPolicy: () => ({ manualEnabled: true, suggested: null }), pos: () => null, settings: () => null },
      stationDeposits: new Map(), stationDepositSignatures: new Map(),
      resolveTicketPayments: () => undefined, announceStationDeposits: () => {},
      autoExecute: () => true, checkoutIntent: () => 'pickup',
      collectSerialsBeforeCharge: () => false,
      needsImmediateSerialCapture: () => false,
      isAlias: () => false, isAnonymous: () => true,
      isWithinBusinessHours: () => true,
      cashRegisterEnabled: () => false, autoCreateDefaultRegister: () => true,
      editingOrderId: () => editingOrderId,
      saleTicket: { recoverLostCharge: () => <T>(charge$: T) => charge$ },
      paymentService: Object.assign(Object.create(PosPaymentService.prototype), {
        processSaleWithPayment: charge, processExistingDigitalTip: digital,
        ordersService: { getOrderById: () => of(savedOrder) }, _savedTotalDiffers: new Subject(),
      }),
      ordersService: { flowPayOrder },
      processing: signal(false), submittedWompiSubMethod: signal(null),
      toastService: { info: jasmine.createSpy('info'), show: jasmine.createSpy('show') },
      sessionId: () => null, tableId: () => null, takeawayOrder: () => false,
      deliveryType: () => null, fulfillment: () => 'entrega',
      paymentCompleted: { emit: jasmine.createSpy('emit') },
      destroyRef: { onDestroy: () => {} },
    });
    return { step, charge, flowPayOrder, digital };
  };

  // QUI-1435 — la orden en edición también pasa por la puerta común.
  it('con cambios sin guardar, o con otro total guardado, no cobra la orden en edición', () => {
    const cash = { mode: 'contado', method: { id: '1', type: 'cash' } };
    const wompi = {
      mode: 'contado', method: { id: '5', type: 'wompi' }, tip: 100, tipType: 'fixed', tipValue: 100,
      wompi: { subMethod: 'NEQUI', payload: { type: 'NEQUI' } },
    };
    for (const submit of [cash, wompi]) {
      for (const [unsaved, total] of [[true, 1000], [false, 1200]] as const) {
        const { step, flowPayOrder, digital } = makeStep(42, { grand_total: total });
        step.cartWithConfirmedSerials = () => ({
          items: [], customer: null, summary: { total: 1000 }, hasUnsavedChanges: unsaved,
        });
        step.handleStationDepositRejection = () => undefined;
        step.onCollectorSubmit(submit as any);
        expect(flowPayOrder).not.toHaveBeenCalled();
        expect(digital).not.toHaveBeenCalled();
        expect(step.paymentCompleted.emit).not.toHaveBeenCalled();
        expect(step.processing()).toBeFalse();
      }
    }
  });

  it('carries resolved tip and waiter to a fresh POS payment', () => {
    const { step, charge } = makeStep();
    step.onCollectorSubmit({
      mode: 'contado', method: { id: '1', type: 'cash' }, amountReceived: 1100,
      tip: 100, tipType: 'fixed', tipValue: 100, tipWaiterId: 7,
    } as any);
    expect(charge.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      tip_amount: 100, tip_type: 'fixed', tip_value: 100, tip_waiter_id: 7,
    }));
  });

  it('carries tip to flow/pay for an edited draft', () => {
    const { step, flowPayOrder } = makeStep(42);
    step.sellerCode.payload = () => ({ seller_code: 'A1' });
    step.onCollectorSubmit({
      mode: 'contado', method: { id: '1', type: 'cash' },
      tip: 100, tipType: 'fixed', tipValue: 100, tipWaiterId: 7,
    } as any);
    expect(flowPayOrder.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      amount: 1100, tip_amount: 100, tip_type: 'fixed', tip_value: 100, tip_waiter_id: 7,
      seller_code: 'A1',
    }));
  });

  it('routes Wallet+cash on an edited draft through the atomic POS writer, not flow/pay', () => {
    const { step, charge, flowPayOrder } = makeStep(42);
    step.cartState = () => ({ items: [], customer: { id: 77 },
      summary: { total: 1000 }, linkedOrderId: 42 });
    step.cartWithConfirmedSerials = step.cartState;
    step.isAnonymous = () => false;
    step.onCollectorSubmit({
      mode: 'contado', method: { id: '1', type: 'cash' },
      legs: [
        { storePaymentMethodId: 1, methodType: 'cash', amount: 500, amountReceived: 500 },
        { storePaymentMethodId: 4, methodType: 'wallet', amount: 500 },
      ],
    } as any);
    expect(flowPayOrder).not.toHaveBeenCalled();
    expect(charge).toHaveBeenCalledTimes(1);
    expect(charge.calls.mostRecent().args[0].linkedOrderId).toBe(42);
    expect(charge.calls.mostRecent().args[6]).toBe(true);
    expect(charge.calls.mostRecent().args[1].idempotencyKey).toBeTruthy();
  });

  it('clears a previously reserved tip when the edited order is retried without one', () => {
    const { step, flowPayOrder } = makeStep(42);
    step.onCollectorSubmit({ mode: 'contado', method: { id: '1', type: 'cash' } } as any);
    expect(flowPayOrder.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      tip_amount: 0, tip_type: 'fixed', tip_value: 0,
    }));
  });

  it('routes a tipped edited Wompi order through the reserved digital processor', () => {
    const { step, flowPayOrder, digital } = makeStep(42);
    step.onCollectorSubmit({
      mode: 'contado', method: { id: '5', type: 'wompi' },
      tip: 100, tipType: 'fixed', tipValue: 100,
      wompi: { subMethod: 'NEQUI', payload: { type: 'NEQUI' } },
    } as any);
    expect(flowPayOrder).not.toHaveBeenCalled();
    expect(digital.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      tip_amount: 100, metadata: jasmine.objectContaining({
        wompiPaymentMethod: { type: 'NEQUI' },
      }),
    }));
  });
});

describe('PosPaymentStepComponent — cod-auto-invoicing S3 contra entrega → crédito libre', () => {
  const makeStep = (opts: { autoEmit?: boolean; customer?: object | null; switched?: boolean } = {}) => {
    const collector = {
      mode: () => 'contado',
      switchToFreeCredit: jasmine.createSpy('switchToFreeCredit').and.returnValue(opts.switched ?? true),
    };
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      cartService: { couponBlocksCharge: () => false },
      sellerCode: { ready: () => true, payload: () => ({}) },
      collector: () => collector,
      settingsFacade: {
        settings: () => ({ invoicing: { pos: { auto_emit: opts.autoEmit ?? true } } }),
      },
      cartState: () => ({ items: [], customer: opts.customer === undefined ? { id: 1 } : opts.customer }),
      isAnonymous: () => false,
      isAlias: () => false,
      toastService: { info: jasmine.createSpy('info') },
    });
    return { step, collector };
  };

  it('switches to free credit and shows the notice when auto-emission is on', () => {
    const { step, collector } = makeStep();
    step.onCollectorMethodSelected({ type: 'cash_on_delivery' });
    expect(collector.switchToFreeCredit).toHaveBeenCalledTimes(1);
    expect(step.toastService.info).toHaveBeenCalledWith(
      'El pago contra entrega requiere crédito libre: el modo de pago se cambiará a crédito libre',
    );
  });

  it('keeps contado silently when auto-emission is off', () => {
    const { step, collector } = makeStep({ autoEmit: false });
    step.onCollectorMethodSelected({ type: 'cash_on_delivery' });
    expect(collector.switchToFreeCredit).not.toHaveBeenCalled();
    expect(step.toastService.info).not.toHaveBeenCalled();
  });

  it('keeps contado for a sale without a saved customer', () => {
    const { step, collector } = makeStep({ customer: null });
    step.onCollectorMethodSelected({ type: 'cash_on_delivery' });
    expect(collector.switchToFreeCredit).not.toHaveBeenCalled();
  });

  it('shows no notice when the collector cannot offer credit', () => {
    const { step } = makeStep({ switched: false });
    step.onCollectorMethodSelected({ type: 'cash_on_delivery' });
    expect(step.toastService.info).not.toHaveBeenCalled();
  });
});

describe('PosPaymentStepComponent — código de vendedor (QUI-1284)', () => {
  const makeStep = (confirmed: boolean) => {
    const focus = jasmine.createSpy('focus').and.returnValue(true);
    const info = jasmine.createSpy('info');
    const processing = jasmine.createSpy('processSaleWithPayment');
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      processing: () => false,
      cartState: () => ({ items: [], summary: {} }),
      cartService: { couponBlocksCharge: () => false },
      sellerCode: {
        ready: () => false,
        confirm: () => Promise.resolve(confirmed),
        sellerName: () => 'Ana Ruiz',
      },
      sellerCodeField: () => ({ focus }),
      toastService: { info },
      paymentService: { processSaleWithPayment: processing },
    });
    return { step, focus, info, processing };
  };

  it('sin un código válido no cobra y lleva el foco al campo', async () => {
    const { step, focus, processing } = makeStep(false);
    step.onCollectorSubmit({ mode: 'contado' } as any);
    await Promise.resolve();
    await Promise.resolve();
    expect(processing).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalled();
  });

  it('código recién digitado: muestra de quién es antes de cobrar', async () => {
    const { step, info, processing } = makeStep(true);
    step.onCollectorSubmit({ mode: 'contado' } as any);
    await Promise.resolve();
    await Promise.resolve();
    expect(processing).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith(jasmine.stringContaining('Ana Ruiz'));
  });
});

describe('PosPaymentStepComponent — forma de pago del encabezado (QUI-1224)', () => {
  const pick = (preferredId: string | null) => {
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      preferredMethodId: () => preferredId,
    });
    return step.preferredMethod([
      { id: 1, type: 'cash' },
      { id: 3, type: 'card' },
    ])?.id;
  };

  it('propone la elegida; sin elección o si ya no existe, la de siempre', () => {
    expect(pick('3')).toBe(3);
    expect(pick(null)).toBeUndefined();
    expect(pick('99')).toBeUndefined();
  });
});

describe('PosPaymentStepComponent — ticket al confirmar Wompi', () => {
  it('pide el ticket una vez, con la orden, solo al confirmarse el pago', () => {
    const afterCharge = jasmine.createSpy('afterCharge');
    const trackPending = jasmine.createSpy('trackPending');
    const emit = jasmine.createSpy('completed');
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      saleTicket: { afterCharge, trackPending },
      paymentCompleted: { emit },
      wompiAwaitingPayment: signal(false),
      wompiAwaitingMessage: signal(''),
      processing: signal(true),
      submittedWompiSubMethod: signal(null),
      isAnonymous: () => false,
      fulfillment: () => null,
      tableId: () => null,
      startWompiPolling: () => undefined,
    });

    step.handleWompiNextAction({ order: { id: 55 }, payment: { id: 9 }, nextAction: { type: 'await' } });
    expect(afterCharge).not.toHaveBeenCalled();
    // Aunque se cierre la ventana, el pago queda en seguimiento.
    expect(trackPending).toHaveBeenCalledOnceWith(55, 9);

    step.onWompiPaymentConfirmed({ transactionId: 'tx' });
    expect(afterCharge).toHaveBeenCalledOnceWith(55);
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
