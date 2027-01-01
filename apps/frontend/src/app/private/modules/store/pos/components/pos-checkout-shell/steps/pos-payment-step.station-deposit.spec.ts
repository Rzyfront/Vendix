import { of, throwError } from 'rxjs';
import { signal } from '@angular/core';
import { PosPaymentStepComponent } from './pos-payment-step.component';

// QUI-1193 — a scheduled service on a station that asks a deposit to reserve.
describe('PosPaymentStepComponent — anticipo de la estación (QUI-1193)', () => {
  const freeLine = {
    id: 'free-1',
    product: { id: '968', name: 'Clase libre', requires_station: true },
    quantity: 1,
    booking: {
      station_id: 3,
      station_name: 'Rampa 1',
      date: '2026-12-02',
      start_time: '09:00',
      end_time: '09:30',
      station_charge: { mode: 'consumable', min_amount: 20000 },
    },
  };
  const pricedLine = {
    ...freeLine,
    id: 'priced-1',
    booking: { ...freeLine.booking, station_charge: { mode: 'rental', min_amount: 15000 } },
  };
  const deposit = { amount: 20000, method: 'cash', store_payment_method_id: 1, request_id: 'req-1' };
  const cash = { mode: 'contado', method: { id: '1', type: 'cash' } } as any;
  const originalRegister = localStorage.getItem('pos_register_id');

  const makeStep = (items: object[], customer: object | null = { id: 9 }) => {
    const charge = jasmine.createSpy('charge').and.returnValue(
      of({ success: true, order: { id: 55, payment_status: 'succeeded' } }),
    );
    const toastService = {
      error: jasmine.createSpy('error'),
      info: jasmine.createSpy('info'),
      warning: jasmine.createSpy('warning'),
      success: jasmine.createSpy('success'),
      show: jasmine.createSpy('show'),
    };
    const cart = { items, customer, summary: { total: 100 }, linkedOrderId: null };
    const step = Object.assign(Object.create(PosPaymentStepComponent.prototype), {
      cartService: { couponBlocksCharge: () => false },
      sellerCode: { ready: () => true },
      cartState: () => cart,
      autoExecute: () => true,
      checkoutIntent: () => 'pickup',
      fulfillment: () => 'entrega',
      tableId: () => null,
      sessionId: () => null,
      editingOrderId: () => null,
      deliveryType: () => null,
      takeawayOrder: () => false,
      authFacade: { isRestaurant: () => false },
      settingsFacade: { tipPolicy: () => ({ manualEnabled: false, suggested: null }) },
      collectSerialsBeforeCharge: () => false,
      serialChoices: new Map(),
      isAlias: () => false,
      isAnonymous: () => false,
      isWithinBusinessHours: () => true,
      cashRegisterEnabled: () => false,
      autoCreateDefaultRegister: () => true,
      processing: signal(false),
      submittedWompiSubMethod: signal(null),
      paymentService: { processSaleWithPayment: charge },
      paymentCompleted: { emit: jasmine.createSpy('completed') },
      requestCustomer: { emit: jasmine.createSpy('requestCustomer') },
      toastService,
      currencyFormat: { format: (n: number) => `$${n}` },
      stationDeposits: new Map(),
      stationDepositSignatures: new Map(),
      pendingDepositSubmit: null,
      depositJustConfirmed: false,
      depositModalOpen: signal(false),
      depositModalAmount: signal(0),
      depositModalTitle: signal(''),
      depositModalSubtitle: signal<string | null>(null),
      depositModalLineId: null,
      depositModalMinimum: 0,
      formatMoney: (n: number) => `$${n}`,
      destroyRef: { onDestroy: () => {} },
    });
    return { step, charge, toastService };
  };

  beforeEach(() => localStorage.setItem('pos_register_id', 'TEST-POS'));
  afterAll(() => {
    if (originalRegister === null) localStorage.removeItem('pos_register_id');
    else localStorage.setItem('pos_register_id', originalRegister);
  });

  it('free service in an anonymous sale: asks to identify a customer and sends nothing', () => {
    const { step, charge, toastService } = makeStep([freeLine], null);
    step.isAnonymous = () => true;
    step.onCollectorSubmit(cash);
    expect(toastService.info).toHaveBeenCalledWith(jasmine.stringContaining('cliente identificado'));
    expect(step.requestCustomer.emit).toHaveBeenCalled();
    expect(step.depositModalOpen()).toBeFalse();
    expect(charge).not.toHaveBeenCalled();
  });

  it('free service with a customer: opens the deposit modal at the minimum and waits', () => {
    const { step, charge } = makeStep([freeLine]);
    step.onCollectorSubmit(cash);
    expect(step.depositModalOpen()).toBeTrue();
    expect(step.depositModalAmount()).toBe(20000);
    expect(step.depositModalSubtitle()).toContain('Rampa 1');
    expect(charge).not.toHaveBeenCalled();
  });

  it('outside business hours the sale is refused before the deposit is asked (no money taken)', () => {
    const { step, charge, toastService } = makeStep([freeLine]);
    step.isWithinBusinessHours = () => false;
    step.onCollectorSubmit(cash);
    expect(toastService.show).toHaveBeenCalledWith(jasmine.objectContaining({ title: 'Fuera del horario de atención' }));
    expect(step.depositModalOpen()).toBeFalse();
    expect(charge).not.toHaveBeenCalled();
  });

  const creditSubmit = {
    mode: 'credito',
    method: { id: '1', type: 'cash' },
    credit: { type: 'installments', numInstallments: 2, frequency: 'monthly', firstInstallmentDate: '2026-01-01', interestRate: 0, interestType: 'simple', initialPayment: 0 },
  } as any;

  it('credit sale: the deposit is asked after the register/hours checks, before the plan is created', () => {
    const { step } = makeStep([freeLine]);
    const credit = jasmine.createSpy('credit');
    step.paymentService.processCreditSaleWithTerms = credit;
    step.onCollectorSubmit(creditSubmit);
    expect(step.depositModalOpen()).toBeTrue();
    expect(credit).not.toHaveBeenCalled();
    expect(step.processing()).toBeFalse();
  });

  it('credit sale outside business hours is refused and the deposit modal never opens', () => {
    const { step, toastService } = makeStep([freeLine]);
    const credit = jasmine.createSpy('credit');
    step.paymentService.processCreditSaleWithTerms = credit;
    step.isWithinBusinessHours = () => false;
    step.onCollectorSubmit(creditSubmit);
    expect(toastService.show).toHaveBeenCalledWith(jasmine.objectContaining({ title: 'Fuera del horario de atención' }));
    expect(step.depositModalOpen()).toBeFalse();
    expect(credit).not.toHaveBeenCalled();
  });

  it('credit sale: a confirmed deposit resumes the plan once, without asking twice', () => {
    const { step } = makeStep([freeLine]);
    const credit = jasmine.createSpy('credit').and.returnValue({ pipe: () => ({ subscribe: () => {} }) });
    step.paymentService.processCreditSaleWithTerms = credit;
    step.onCollectorSubmit(creditSubmit);
    step.onStationDepositConfirmed({ amount: 20000 } as any);
    expect(credit).toHaveBeenCalledTimes(1);
    expect(step.depositModalOpen()).toBeFalse();
  });

  it('la venta a crédito dice si era una orden guardada: de eso depende su ticket', () => {
    const sell = (editingId: number | null, linkedOrderId: number | null) => {
      const { step } = makeStep([]);
      step.cartState().linkedOrderId = linkedOrderId;
      step.editingOrderId = () => editingId;
      step.paymentService.processCreditSaleWithTerms = () => of({ success: true, order: { id: 55 } });
      step.onCollectorSubmit(creditSubmit);
      return step.paymentCompleted.emit.calls.mostRecent().args[0];
    };
    expect(sell(null, null)).toEqual(jasmine.objectContaining({ isCreditSale: true, isSavedOrder: false }));
    expect(sell(5, null).isSavedOrder).toBeTrue();
    expect(sell(null, 5).isSavedOrder).toBeTrue();
  });

  it('closing the modal without a deposit sends nothing and explains why', () => {
    const { step, charge, toastService } = makeStep([freeLine]);
    step.onCollectorSubmit(cash);
    step.depositModalOpen.set(false);
    step.onStationDepositClosed();
    expect(charge).not.toHaveBeenCalled();
    expect(toastService.warning).toHaveBeenCalledWith(jasmine.stringContaining('no se confirma sin el anticipo'));
  });

  it('a confirmed deposit continues the sale carrying it in booking.deposit and announces it', () => {
    const { step, charge, toastService } = makeStep([freeLine]);
    step.onCollectorSubmit(cash);
    step.onStationDepositConfirmed(deposit);
    // The modal also reports `closed` after the parent closes it: that is not a cancellation.
    step.onStationDepositClosed();
    expect(charge).toHaveBeenCalledTimes(1);
    const sentCart = charge.calls.mostRecent().args[0];
    expect(sentCart.items[0].booking.deposit).toEqual(deposit);
    expect(toastService.warning).not.toHaveBeenCalled();
    expect(toastService.success).toHaveBeenCalledWith('Anticipo registrado');
    expect(step.stationDeposits.size).toBe(0);
  });

  it('a failed sale keeps the deposit (same request_id) so the retry does not ask again', () => {
    const { step, charge } = makeStep([freeLine]);
    charge.and.returnValue(throwError(() => new Error('boom')));
    step.onCollectorSubmit(cash);
    step.onStationDepositConfirmed(deposit);
    expect(step.stationDeposits.get('free-1')).toEqual(deposit);
    step.depositModalOpen.set(false);
    step.processing.set(false);
    step.onCollectorSubmit(cash);
    expect(step.depositModalOpen()).toBeFalse();
    expect(charge).toHaveBeenCalledTimes(2);
    expect(charge.calls.mostRecent().args[0].items[0].booking.deposit.request_id).toBe('req-1');
  });

  it('priced service paid by gateway: blocks with the minimum needed', () => {
    const { step, charge, toastService } = makeStep([pricedLine]);
    step.onCollectorSubmit({ mode: 'contado', method: { id: '9', type: 'wompi' } } as any);
    expect(toastService.error).toHaveBeenCalledWith(jasmine.stringContaining('$15000'));
    expect(charge).not.toHaveBeenCalled();
  });

  it('priced service paid in cash goes through without a separate deposit', () => {
    const { step, charge } = makeStep([pricedLine]);
    step.onCollectorSubmit(cash);
    expect(step.depositModalOpen()).toBeFalse();
    expect(charge).toHaveBeenCalledTimes(1);
    expect(charge.calls.mostRecent().args[0].items[0].booking.deposit).toBeUndefined();
  });

  it('a station that asks nothing leaves the sale untouched', () => {
    const plain = { ...freeLine, booking: { ...freeLine.booking, station_charge: { mode: 'none', min_amount: 0 } } };
    const { step, charge } = makeStep([plain]);
    step.onCollectorSubmit(cash);
    expect(step.depositModalOpen()).toBeFalse();
    expect(charge).toHaveBeenCalledTimes(1);
  });

  describe('delivery (deferred execution) with a consumable deposit (S2.5, L5)', () => {
    it('blocks with a clear message and emits nothing', () => {
      const { step, charge, toastService } = makeStep([freeLine]);
      step.autoExecute = () => false;
      step.paymentReady = { emit: jasmine.createSpy('paymentReady') };
      step.onCollectorSubmit(cash);
      expect(toastService.error).toHaveBeenCalledWith(jasmine.stringContaining('venta de mostrador'));
      expect(toastService.error).toHaveBeenCalledWith(jasmine.stringContaining('$20000'));
      expect(step.paymentReady.emit).not.toHaveBeenCalled();
      expect(charge).not.toHaveBeenCalled();
    });

    it('without station lines it emits the payment as before', () => {
      const plain = { id: 'p', product: { id: '1', name: 'X' }, quantity: 1 };
      const { step, toastService } = makeStep([plain]);
      step.autoExecute = () => false;
      step.paymentReady = { emit: jasmine.createSpy('paymentReady') };
      step.onCollectorSubmit(cash);
      expect(step.paymentReady.emit).toHaveBeenCalledTimes(1);
      expect(toastService.error).not.toHaveBeenCalled();
    });
  });

  describe('deposit rejected by the backend (P2-1)', () => {
    const rejection = (code: string, details?: object) =>
      throwError(() => ({ status: 400, error: { error_code: code, message: 'msg backend', ...(details ? { details } : {}) } }));

    for (const code of ['SERVICE_DEPOSIT_012', 'SERVICE_DEPOSIT_013', 'SERVICE_DEPOSIT_014', 'SERVICE_DEPOSIT_004']) {
      it(`${code}: drops the deposit and the next submit reopens the modal`, () => {
        const { step, charge, toastService } = makeStep([freeLine]);
        charge.and.returnValue(rejection(code));
        step.onCollectorSubmit(cash);
        step.onStationDepositConfirmed(deposit);
        expect(step.stationDeposits.size).toBe(0);
        expect(step.stationDepositSignatures.size).toBe(0);
        expect(toastService.show).toHaveBeenCalledWith(jasmine.objectContaining({ description: 'msg backend' }));
        step.processing.set(false);
        step.onCollectorSubmit(cash);
        expect(step.depositModalOpen()).toBeTrue();
      });
    }

    it('POS_BOOKING_INVALID at booking_validation drops the deposit', () => {
      const { step, charge } = makeStep([freeLine]);
      charge.and.returnValue(rejection('POS_BOOKING_INVALID', { stage: 'booking_validation' }));
      step.onCollectorSubmit(cash);
      step.onStationDepositConfirmed(deposit);
      expect(step.stationDeposits.size).toBe(0);
    });

    it('a network error keeps the deposit', () => {
      const { step, charge } = makeStep([freeLine]);
      charge.and.returnValue(throwError(() => ({ status: 0, error: new Error('Failed to fetch') })));
      step.onCollectorSubmit(cash);
      step.onStationDepositConfirmed(deposit);
      expect(step.stationDeposits.get('free-1')).toEqual(deposit);
    });
  });

  describe('missing station quote (P3-2, hotfix prod 9-dic: el POS no pedía el anticipo)', () => {
    const noQuote = { ...freeLine, booking: { ...freeLine.booking, station_charge: undefined } };
    const refreshTo = (step: any, line: object | null, stillMissing = 0) =>
      jasmine.createSpy('refresh').and.callFake(() => {
        if (line) step.cartState().items = [line];
        return of(stillMissing);
      });

    it('reads the quote again BEFORE sending: a station that asks a deposit opens the modal and sends nothing', () => {
      const { step, charge } = makeStep([noQuote]);
      step.cartService = { couponBlocksCharge: () => false, refreshMissingStationCharges: refreshTo(step, freeLine) };
      step.onCollectorSubmit(cash);
      expect(step.cartService.refreshMissingStationCharges).toHaveBeenCalledTimes(1);
      expect(step.depositModalOpen()).toBeTrue();
      expect(step.depositModalAmount()).toBe(20000);
      expect(charge).not.toHaveBeenCalled();
    });

    it('a quote that still cannot be read blocks the sale with a clear message (nothing is sent)', () => {
      const { step, charge, toastService } = makeStep([noQuote]);
      step.cartService = { couponBlocksCharge: () => false, refreshMissingStationCharges: refreshTo(step, null, 1) };
      step.onCollectorSubmit(cash);
      expect(toastService.error).toHaveBeenCalledWith('No se pudo consultar el anticipo de la estación. Intenta de nuevo.');
      expect(step.depositModalOpen()).toBeFalse();
      expect(charge).not.toHaveBeenCalled();
    });

    it('a failed re-read (error) also blocks the sale', () => {
      const { step, charge, toastService } = makeStep([noQuote]);
      step.cartService = { couponBlocksCharge: () => false, refreshMissingStationCharges: () => throwError(() => new Error('offline')) };
      step.onCollectorSubmit(cash);
      expect(toastService.error).toHaveBeenCalledWith('No se pudo consultar el anticipo de la estación. Intenta de nuevo.');
      expect(charge).not.toHaveBeenCalled();
    });

    it('r3: a delivery sale (deferred execution) also reads the missing quote again before emitting', () => {
      const { step } = makeStep([noQuote]);
      step.autoExecute = () => false;
      step.paymentReady = { emit: jasmine.createSpy('paymentReady') };
      step.cartService = { couponBlocksCharge: () => false, refreshMissingStationCharges: refreshTo(step, null, 1) };
      step.onCollectorSubmit(cash);
      expect(step.cartService.refreshMissingStationCharges).toHaveBeenCalledTimes(1);
      expect(step.paymentReady.emit).not.toHaveBeenCalled();
    });

    it('regression: once read, a station that asks nothing sends the sale once', () => {
      const { step, charge } = makeStep([noQuote]);
      const none = { ...freeLine, booking: { ...freeLine.booking, station_charge: { mode: 'none', min_amount: 0 } } };
      step.cartService = { couponBlocksCharge: () => false, refreshMissingStationCharges: refreshTo(step, none) };
      step.onCollectorSubmit(cash);
      expect(step.depositModalOpen()).toBeFalse();
      expect(charge).toHaveBeenCalledTimes(1);
    });
  });

  describe('stale deposits (P3-4)', () => {
    it('drops the deposit when its line leaves the cart', () => {
      const { step, charge } = makeStep([freeLine]);
      charge.and.returnValue(throwError(() => new Error('boom')));
      step.onCollectorSubmit(cash);
      step.onStationDepositConfirmed(deposit);
      step.cartState = () => ({ items: [], customer: { id: 9 }, summary: { total: 0 }, linkedOrderId: null });
      step.pruneStationDeposits(step.cartState());
      expect(step.stationDeposits.size).toBe(0);
      expect(step.stationDepositSignatures.size).toBe(0);
    });

    it('drops the deposit when the booking or the minimum of the line changes, asking again', () => {
      const { step, charge } = makeStep([freeLine]);
      charge.and.returnValue(throwError(() => new Error('boom')));
      step.onCollectorSubmit(cash);
      step.onStationDepositConfirmed(deposit);
      expect(step.stationDeposits.has('free-1')).toBeTrue();
      const moved = { ...freeLine, booking: { ...freeLine.booking, start_time: '10:00' } };
      step.cartState = () => ({ items: [moved], customer: { id: 9 }, summary: { total: 100 }, linkedOrderId: null });
      step.depositModalOpen.set(false);
      step.onCollectorSubmit(cash);
      expect(step.stationDeposits.has('free-1')).toBeFalse();
      expect(step.depositModalOpen()).toBeTrue();
    });

    it('keeps the deposit of an unchanged line', () => {
      const { step, charge } = makeStep([freeLine]);
      charge.and.returnValue(throwError(() => new Error('boom')));
      step.onCollectorSubmit(cash);
      step.onStationDepositConfirmed(deposit);
      step.pruneStationDeposits(step.cartState());
      expect(step.stationDeposits.get('free-1')).toEqual(deposit);
    });
  });
});
