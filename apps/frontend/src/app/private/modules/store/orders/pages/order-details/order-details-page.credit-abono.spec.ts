import { signal } from '@angular/core';
import { of, throwError } from 'rxjs';
import { OrderDetailsPageComponent } from './order-details-page.component';

/** QUI-1287 — abonar una venta a crédito combinando métodos de pago. */
describe('OrderDetailsPageComponent — abono a crédito con varios métodos', () => {
  const proto = OrderDetailsPageComponent.prototype as any;
  const destroyRef = { onDestroy: () => () => undefined };
  const combined = {
    storePaymentMethodId: 1,
    methodType: 'cash',
    mode: 'contado',
    amount: 90000,
    amountReceived: 50000,
    installmentId: 31,
    legs: [
      { storePaymentMethodId: 1, methodType: 'cash', amount: 40000, amountReceived: 50000 },
      { storePaymentMethodId: 9, methodType: 'wompi', amount: 50000 },
    ],
    wompi: { subMethod: 'NEQUI', payload: { type: 'NEQUI', phone_number: '3000000000' } },
  };

  function page(response$: any, credit = true) {
    const self = Object.create(proto);
    Object.assign(self, {
      orderId: '5',
      destroyRef,
      order: signal<any>({ id: 5 }),
      isCreditOrder: signal(credit),
      isManualPayPending: signal(false),
      isProcessingAction: signal(false),
      showPayModal: signal(true),
      payModalError: signal<unknown>(null),
      verifyingPaymentId: signal<number | null>(null),
      discardingPaymentId: signal<number | null>(null),
      answeringAddi: signal<unknown>(null),
      dialogService: { confirm: jasmine.createSpy('confirm').and.resolveTo(true) },
      abonoAttempt: null,
      saleTicket: { afterCharge: jasmine.createSpy('afterCharge').and.resolveTo(), trackPending: jasmine.createSpy('trackPending'), trackTransfer: jasmine.createSpy('trackTransfer'), recoverLostCharge: jasmine.createSpy('recoverLostCharge').and.returnValue((charge$: unknown) => charge$), attended: jasmine.createSpy('attended').and.returnValue(false) },
      settingsFacade: { tipPolicy: signal({ manualEnabled: false }) },
      currencyService: { format: (n: number) => `$${n}` },
      toastService: jasmine.createSpyObj('toast', ['success', 'error', 'info', 'warning']),
      loadData: jasmine.createSpy('loadData'),
      ordersService: {
        flowCreditPayment: jasmine.createSpy('flowCreditPayment').and.returnValue(response$),
        flowPayOrder: jasmine.createSpy('flowPayOrder').and.returnValue(response$),
        answerAddiLatePayment: jasmine.createSpy('answerAddiLatePayment').and.returnValue(response$),
        discardOnlineAbono: jasmine.createSpy('discardOnlineAbono').and.returnValue(response$),
        verifyOnlineAbono: jasmine.createSpy('verifyOnlineAbono').and.returnValue(response$),
      },
    });
    return self;
  }

  /** Como los lanza `StoreOrdersService`: el original va en `cause`. */
  const apiError = (status: number, details?: object) =>
    throwError(() => Object.assign(new Error('Error'), { cause: { status, error: { details } } }));

  it('un cobro que respondió bien pide el ticket de la orden una sola vez; uno rechazado no', () => {
    const paid = page(of({ payment: {}, payment_recorded: true }));
    paid.onPaymentSubmitted(combined);
    expect(paid.saleTicket.afterCharge).toHaveBeenCalledOnceWith('5', { invoice: false });

    expect(paid.saleTicket.trackTransfer).not.toHaveBeenCalled();

    const waiting = page(of({ payment: { id: 9 }, awaiting_transfer: true }), false);
    waiting.onPaymentSubmitted(combined);
    expect(waiting.saleTicket.trackTransfer).toHaveBeenCalledOnceWith('5', jasmine.objectContaining({ payment: { id: 9 } }));

    const rejected = page(apiError(409));
    rejected.onPaymentSubmitted(combined);
    expect(rejected.saleTicket.afterCharge).not.toHaveBeenCalled();

    // Sin respuesta, el cobro pudo quedar registrado.
    const lost = page(apiError(0), false);
    lost.onPaymentSubmitted(combined);
    expect(lost.saleTicket.afterCharge).toHaveBeenCalledOnceWith('5', { uncertain: true, since: jasmine.any(Number) });
  });

  it('un abono en línea por confirmar queda en seguimiento; uno aprobado o rechazado no', () => {
    const abonar = (state: string) => {
      const self = page(of({ payment: {}, payment_recorded: false, online_payment: { payment_id: 8, amount: 50000, state, next_action: null } }));
      self.onPaymentSubmitted(combined);
      return self.saleTicket.trackPending;
    };
    expect(abonar('pending')).toHaveBeenCalledOnceWith('5', 8, { invoice: false });
    expect(abonar('succeeded')).not.toHaveBeenCalled();
    expect(abonar('failed')).not.toHaveBeenCalled();
  });

  it('«Verificar pago» pide el ticket; descartar un pago no', async () => {
    const approved = page(of({ state: 'succeeded' }));
    approved.verifyOnlineAbono(8);
    expect(approved.saleTicket.afterCharge).toHaveBeenCalledOnceWith('5', { invoice: false });

    const cancelled = page(of({ state: 'cancelled' }));
    cancelled.verifyOnlineAbono(8);
    expect(cancelled.saleTicket.afterCharge).not.toHaveBeenCalled();

    const discarded = page(of({ state: 'failed' }));
    await discarded.discardOnlineAbono({ id: 8, amount: 50000 });
    expect(discarded.saleTicket.afterCharge).not.toHaveBeenCalled();
  });

  it('abono en línea o Addi con respuesta perdida: revisa la orden; un rechazo o «la canceló», no', async () => {
    const late = { id: 8, amount: 50000 };
    const run = async (response$: unknown, action: (self: any) => unknown) => {
      const self = page(response$, false);
      self.toastService.error.and.stub();
      await action(self);
      return self.saleTicket.afterCharge;
    };
    const abono = { invoice: false, uncertain: true, since: jasmine.any(Number) };
    const verify = (self: any) => self.verifyOnlineAbono(8);
    const discard = (self: any) => self.discardOnlineAbono(late);
    const addi = (answer: string) => (self: any) => self.answerAddi(late, answer);
    expect(await run(apiError(504), verify)).toHaveBeenCalledOnceWith('5', abono);
    expect(await run(apiError(504), discard)).toHaveBeenCalledOnceWith('5', abono);
    expect(await run(apiError(504), addi('paid'))).toHaveBeenCalledOnceWith('5', { uncertain: true, since: jasmine.any(Number) });
    expect(await run(apiError(504), addi('returned'))).not.toHaveBeenCalled();
    for (const action of [verify, discard, addi('paid')]) {
      expect(await run(apiError(409), action)).not.toHaveBeenCalled();
    }
  });

  it('solo «Addi me la pagó» pide el ticket', async () => {
    const late = { id: 8, amount: 50000 };
    const paid = page(of({ message: 'Ya cuenta' }), false);
    await paid.answerAddi(late, 'paid');
    expect(paid.saleTicket.afterCharge).toHaveBeenCalledOnceWith('5');

    // La orden ya estaba pagada por otro medio: ese dinero queda por devolver.
    const surplus = page(of({ message: 'Devuélvelo', payment_applied: false }), false);
    await surplus.answerAddi(late, 'paid');
    expect(surplus.saleTicket.afterCharge).not.toHaveBeenCalled();

    const returned = page(of({ message: 'Listo' }), false);
    await returned.answerAddi(late, 'returned');
    expect(returned.saleTicket.afterCharge).not.toHaveBeenCalled();
  });

  it('«Confirmar Pago» saca primero el ticket y después el tiquete de despacho', async () => {
    const self = page(of({}));
    const calls: string[] = [];
    Object.assign(self, {
      isCodPending: signal(false),
      hasUnregisteredBalance: signal(false),
      autoPrintDispatchTicket: jasmine.createSpy('despacho').and.callFake(async () => {
        calls.push('despacho');
      }),
    });
    self.ordersService.flowConfirmPayment = () => of({});
    self.saleTicket.afterCharge.and.callFake(async () => {
      calls.push('ticket');
    });
    self.confirmPayment();
    await new Promise((resolve) => setTimeout(resolve));
    expect(self.saleTicket.recoverLostCharge).toHaveBeenCalledOnceWith(5);
    expect(self.saleTicket.afterCharge).toHaveBeenCalledOnceWith('5', { dispatch: false });
    expect(calls).toEqual(['ticket', 'despacho']);

    // Otra caja ya lo había confirmado, y sacó los dos: aquí no se repite ninguno.
    calls.length = 0;
    self.ordersService.flowConfirmPayment = () => of({ payment_confirmation_applied: false });
    self.confirmPayment();
    await new Promise((resolve) => setTimeout(resolve));
    expect(calls).toEqual([]);

    const retryAfter = async (status: number) => {
      calls.length = 0;
      self.ordersService.flowConfirmPayment = () => apiError(status);
      self.confirmPayment();
      await new Promise((resolve) => setTimeout(resolve));
      self.ordersService.flowConfirmPayment = () => of({ payment_confirmation_applied: false });
      self.confirmPayment();
      await new Promise((resolve) => setTimeout(resolve));
      return calls;
    };
    // Un rechazo no confirmó nada: lo confirmó otra caja.
    expect(await retryAfter(409)).toEqual([]);
    // Sin respuesta, y lo había cobrado otra caja: el ticket decide por la fecha y el despacho no sale.
    expect(await retryAfter(0)).toEqual(['ticket']);
    expect(self.saleTicket.afterCharge.calls.mostRecent().args[1]).toEqual({
      dispatch: false,
      uncertain: true,
      since: jasmine.any(Number),
    });
    // Sin respuesta, y era de este equipo: salen los dos.
    self.saleTicket.afterCharge.and.callFake(async () => {
      calls.push('ticket');
      self.saleTicket.attended.and.returnValue(true);
    });
    self.saleTicket.attended.and.returnValue(false);
    expect(await retryAfter(0)).toEqual(['ticket', 'despacho']);
    // Los dos ya salieron al aparecer pagada la orden: el reintento no los repite.
    self.saleTicket.attended.and.returnValue(true);
    expect(await retryAfter(0)).toEqual([]);

    // Falló en esta orden y se pasó a otra, que confirmó otra caja: su ticket no se repite.
    self.saleTicket.attended.and.returnValue(false);
    calls.length = 0;
    self.ordersService.flowConfirmPayment = () => apiError(0);
    self.confirmPayment();
    await new Promise((resolve) => setTimeout(resolve));
    self.orderId = '6';
    self.ordersService.flowConfirmPayment = () => of({ payment_confirmation_applied: false });
    self.confirmPayment();
    await new Promise((resolve) => setTimeout(resolve));
    expect(calls).toEqual([]);
  });

  it('«Confirmar Pago» sin dinero nuevo no repite el ticket, ni el tiquete que salió con «Addi me la pagó»', async () => {
    const run = async (late_return: object | undefined, decision: boolean | null, printed = false) => {
      const self = page(of({}));
      const dispatch = jasmine.createSpy('despacho').and.resolveTo();
      const payments = [{ id: 8, state: 'succeeded', gateway_response: { late_return } }];
      Object.assign(self, {
        isCodPending: signal(false),
        hasUnregisteredBalance: signal(false),
        autoPrintDispatchTicket: dispatch,
        dispatchTicketPrint: { saleTicketPrinted: () => printed, saleDecision: () => decision },
      });
      self.ordersService.flowConfirmPayment = () =>
        of({ payment_confirmation_applied: true, payment_collected: false, payments });
      self.confirmPayment();
      await new Promise((resolve) => setTimeout(resolve));
      expect(self.saleTicket.afterCharge).not.toHaveBeenCalled();
      return dispatch.calls.count();
    };
    const answered = { status: 'kept', answered_by_user_id: 3 };
    expect(await run(answered, true)).toBe(0);
    expect(await run(answered, null, true)).toBe(0);
    // Addi la aprobó sola: nadie ha sacado el tiquete de despacho.
    expect(await run({ status: 'kept' }, true)).toBe(1);
  });

  it('procesar la orden pide el ticket solo si llevaba cobro', () => {
    const run = (flow: object, response$: any = of({ state: 'finished' })) => {
      const self = page(of({}));
      Object.assign(self, { showFastTrackModal: signal(true), fastTrackEnabled: signal(true), order: signal({ id: 5, state: 'processing' }), printFastTrackDispatch: async () => undefined });
      self.ordersService.flowFastTrack = () => response$;
      self.submitFastTrack({ flow });
      return self.saleTicket.afterCharge;
    };
    expect(run({ payment: {} })).toHaveBeenCalledOnceWith('5', { shippedNow: false });
    // Cobró y despachó de una vez: el tiquete de despacho «Al vender» todavía no ha salido.
    const shipped$ = of({ state: 'shipped', payment_applied: true, shipped_now: true });
    expect(run({ payment: {} }, shipped$)).toHaveBeenCalledOnceWith('5', { shippedNow: true });
    expect(run({})).not.toHaveBeenCalled();

    // Otro equipo ya la había cobrado: esta petición no cobró nada.
    expect(run({ payment: {} }, of({ state: 'finished', payment_applied: false }))).not.toHaveBeenCalled();
    expect(run({ payment: {} }, apiError(400))).not.toHaveBeenCalled();

    // Cobró y falló el envío, o se perdió la respuesta: sale si la orden quedó pagada.
    const failed$ = apiError(409, { payment_applied: true });
    const lost = { uncertain: true, since: jasmine.any(Number), shippedNow: true };
    expect(run({ payment: {} }, failed$)).toHaveBeenCalledOnceWith('5', lost);
    expect(run({ payment: {} }, apiError(0))).toHaveBeenCalledOnceWith('5', lost);
    expect(run({}, failed$)).not.toHaveBeenCalled();
  });

  describe('procesar la orden completa: tiquete de despacho', () => {
    const run = async (over: Record<string, any> = {}) => {
      const calls: string[] = [];
      const self = page(of({}));
      const delivery_type = over['delivery_type'] ?? 'home_delivery';
      Object.assign(self, {
        order: signal<any>({ id: 5, state: 'created', delivery_type: 'pickup' }),
        showFastTrackModal: signal(true),
        fastTrackEnabled: signal(true),
        dispatchTicketPrint: { printsOnDispatch: () => over['onDispatch'] ?? true },
        autoPrintDispatchTicket: async (_order: unknown, moment: string) => void calls.push(moment),
      });
      // El ticket y el tiquete de la venta salen de `afterCharge`; el del despacho los espera.
      self.saleTicket.afterCharge.and.callFake(async (_id: string, { shippedNow }: { shippedNow: boolean }) => {
        await Promise.resolve();
        calls.push(shippedNow ? 'ticket + venta' : 'ticket');
      });
      const shipped_now = over['shipped_now'] ?? true;
      self.ordersService.flowFastTrack = () =>
        over['response$'] ?? of({ state: shipped_now ? 'finished' : 'processing', payment_applied: over['payment_applied'] ?? true, shipped_now });
      // El envío se asignó en esta misma ventana: vale la orden releída.
      self.ordersService.getOrderById = () => of({ id: 5, state: 'finished', delivery_type });
      self.submitFastTrack({ flow: over['paid'] ? {} : { payment: {} } });
      await new Promise((resolve) => setTimeout(resolve));
      return calls;
    };

    it('sale una vez, detrás del ticket y del tiquete de la venta', async () => {
      expect(await run()).toEqual(['ticket + venta', 'dispatch']);
      expect(await run({ onDispatch: false })).toEqual(['ticket + venta']);
    });

    it('ya pagada, aquí o en otro equipo, saca solo el del despacho', async () => {
      expect(await run({ paid: true })).toEqual(['dispatch']);
      expect(await run({ payment_applied: false })).toEqual(['dispatch']);
    });

    it('cobró, despachó y falló después: sale detrás del ticket; si no despachó, no', async () => {
      const fail = (details: object) => run({ response$: apiError(409, { payment_applied: true, ...details }) });
      expect(await fail({ shipped_now: true })).toEqual(['ticket + venta', 'dispatch']);
      expect(await fail({})).toEqual(['ticket + venta']);
    });

    it('sin envío o sin despacharla ahora no lo saca', async () => {
      expect(await run({ delivery_type: 'pickup' })).toEqual(['ticket + venta']);
      expect(await run({ shipped_now: false })).toEqual(['ticket']);
    });
  });

  it('avisa que quedó contra entrega; una transferencia por verificar no lo es', () => {
    const charge = (response: object) => {
      const self = page(of({ payment: {}, payment_recorded: false, ...response }), false);
      self.onPaymentSubmitted({ ...combined, legs: undefined, wompi: undefined });
      return self.saleTicket.afterCharge.calls.mostRecent().args;
    };
    expect(charge({})).toEqual(['5', { invoice: true, cashOnDelivery: true }]);
    expect(charge({ awaiting_transfer: true })).toEqual(['5', { invoice: true }]);
  });

  it('envía cada método con su monto, la cuota, el medio en línea y una clave de intento', () => {
    const self = page(
      of({
        payment: {},
        payment_recorded: true,
        online_payment: { payment_id: 8, amount: 50000, state: 'pending', next_action: null },
      }),
    );
    self.onPaymentSubmitted(combined);

    const [orderId, dto] = self.ordersService.flowCreditPayment.calls.mostRecent().args;
    expect(orderId).toBe('5');
    expect(dto.amount).toBe(90000);
    expect(dto.installment_id).toBe(31);
    expect(dto.payments).toEqual([
      { store_payment_method_id: 1, amount: 40000, amount_received: 50000 },
      { store_payment_method_id: 9, amount: 50000 },
    ]);
    expect(dto.wompi_payment_method).toEqual({ type: 'NEQUI', phone_number: '3000000000' });
    expect(dto.idempotency_key).toBeTruthy();
    expect(self.toastService.success).toHaveBeenCalled();
    expect(self.toastService.info.calls.mostRecent().args[0]).toContain('$50000 queda pendiente');
  });

  it('un abono solo en línea no se anuncia como pago registrado', () => {
    const self = page(
      of({
        payment: {},
        payment_recorded: false,
        online_payment: { payment_id: 8, amount: 50000, state: 'pending', next_action: null },
      }),
    );
    self.onPaymentSubmitted({ ...combined, legs: undefined, methodType: 'wompi' });
    expect(self.toastService.success).not.toHaveBeenCalled();
    expect(self.toastService.info).toHaveBeenCalled();
  });

  it('solo ofrece cerrar la mesa si el abono registró dinero', () => {
    const abonar = (payment_recorded: boolean) => {
      const self = page(of({ payment: {}, payment_recorded }));
      self.maybeOfferCloseTableAfterPayment = jasmine.createSpy('cerrarMesa');
      self.onPaymentSubmitted(combined);
      return self.maybeOfferCloseTableAfterPayment;
    };
    expect(abonar(false)).not.toHaveBeenCalled();
    expect(abonar(true)).toHaveBeenCalledTimes(1);
  });

  it('reintentar el mismo abono tras un error conserva la clave; otro monto la cambia', () => {
    const self = page(throwError(() => new Error('red')));
    const key = () =>
      self.ordersService.flowCreditPayment.calls.mostRecent().args[1].idempotency_key;
    self.onPaymentSubmitted(combined);
    const first = key();
    self.onPaymentSubmitted(combined);
    expect(key()).toBe(first);
    // Corregir el efectivo recibido no es otro abono.
    self.onPaymentSubmitted({
      ...combined,
      legs: combined.legs.map((leg: any) => (leg.amountReceived ? { ...leg, amountReceived: 60000 } : leg)),
    });
    expect(self.ordersService.flowCreditPayment.calls.mostRecent().args[1].payments[0].amount_received).toBe(60000);
    expect(key()).toBe(first);
    self.onPaymentSubmitted({
      ...combined,
      legs: combined.legs.map((leg: any, i: number) => (i === 1 ? { ...leg, amount: 40000 } : leg)),
    });
    expect(key()).not.toBe(first);
  });

  it('un método rechazado muestra el motivo que dio el servidor', () => {
    const message = 'El cliente no tiene una Wallet activa en esta tienda. No se registró ningún pago.';
    const error_code = 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED';
    const self = page(
      throwError(() => ({ errorCode: error_code, cause: { error: { error_code, message } } })),
    );
    self.onPaymentSubmitted(combined);
    expect(self.toastService.error).toHaveBeenCalledOnceWith(message);
  });

  it('el cobro de contado no lleva clave de abono ni datos en línea', () => {
    const self = page(of({ payment: {} }), false);
    self.onPaymentSubmitted({ ...combined, wompi: undefined, installmentId: undefined });
    const dto = self.ordersService.flowPayOrder.calls.mostRecent().args[1];
    expect(dto.payments).toHaveSize(2);
    expect('idempotency_key' in dto).toBeFalse();
    expect('amount' in dto).toBeFalse();
    expect(self.ordersService.flowCreditPayment).not.toHaveBeenCalled();
  });

  it('«Verificar pago» recarga la orden solo cuando el estado ya es definitivo', () => {
    const pending = page(of({ state: 'pending' }));
    pending.verifyOnlineAbono(8);
    expect(pending.loadData).not.toHaveBeenCalled();
    expect(pending.verifyingPaymentId()).toBeNull();

    const approved = page(of({ state: 'succeeded' }));
    approved.verifyOnlineAbono(8);
    expect(approved.ordersService.verifyOnlineAbono).toHaveBeenCalledOnceWith(8);
    expect(approved.loadData).toHaveBeenCalled();
  });

  it('«Verificar pago» trae la página del banco cuando PSE ya la entregó', () => {
    const self = page(
      of({ state: 'pending', next_action: { type: 'redirect', url: 'https://banco.example', qr_image: null } }),
    );
    self.verifyOnlineAbono(8);
    expect(self.loadData).toHaveBeenCalled();
    expect(self.toastService.info.calls.mostRecent().args[0]).toContain('Historial de Pagos');
  });

  it('un pago aprobado que no cupo en el saldo no se anuncia como aplicado', () => {
    const self = page(of({ state: 'succeeded', unapplied_amount: 20000 }));
    self.verifyOnlineAbono(8);
    expect(self.toastService.success).not.toHaveBeenCalled();
    expect(self.toastService.warning.calls.mostRecent().args[0]).toContain('$20000 no se aplicó');
  });

  describe('«Descartar»', () => {
    const payment = { id: 8, amount: 50000 };

    it('pide confirmación y libera el monto', async () => {
      const self = page(of({ state: 'failed' }));
      await self.discardOnlineAbono(payment);
      expect(self.ordersService.discardOnlineAbono).toHaveBeenCalledOnceWith(8);
      expect(self.toastService.success.calls.mostRecent().args[0]).toContain('$50000');
      expect(self.loadData).toHaveBeenCalled();
      expect(self.discardingPaymentId()).toBeNull();
    });

    it('sin confirmar no hace nada', async () => {
      const self = page(of({ state: 'failed' }));
      self.dialogService.confirm.and.resolveTo(false);
      await self.discardOnlineAbono(payment);
      expect(self.ordersService.discardOnlineAbono).not.toHaveBeenCalled();
    });

    it('si el cliente ya había pagado, informa que se aplicó', async () => {
      const self = page(of({ state: 'succeeded', unapplied_amount: 0 }));
      await self.discardOnlineAbono(payment);
      expect(self.toastService.success.calls.mostRecent().args[0]).toContain('confirmado');
    });

    it('si Wompi no responde, dice que no se descartó', async () => {
      const self = page(throwError(() => ({ errorCode: 'PAY_CREDIT_DISCARD_UNVERIFIED' })));
      await self.discardOnlineAbono(payment);
      expect(self.toastService.error.calls.mostRecent().args[0]).toContain('no se descartó');
      expect(self.discardingPaymentId()).toBeNull();
    });
  });

  describe('QUI-1406: compra tardía con Addi', () => {
    const late = (status: string) => ({
      id: 8, amount: 50000, state: 'cancelled', gateway_response: { late_return: { status, message: 'x' } },
    });

    it('solo ofrece contestar si Addi no la canceló y la persona puede cobrar', () => {
      const self = page(of({}), false);
      self.hasNamedPermission = () => true;
      for (const status of ['pending', 'asking', 'held', 'returned', 'kept']) {
        expect(self.canAnswerAddi(late(status))).withContext(status).toBeFalse();
      }
      expect(self.canAnswerAddi(late('rejected'))).toBeTrue();
      expect(self.canAnswerAddi(late('unconfirmed'))).toBeTrue();
      self.hasNamedPermission = () => false;
      expect(self.canAnswerAddi(late('rejected'))).toBeFalse();
    });

    it('sin resolver dice que está por revisar', () => {
      const self = page(of({}), false);
      expect(self.isAddiUnderReview(late('rejected'))).toBeTrue();
      expect(self.isAddiUnderReview(late('returned'))).toBeFalse();
      expect(self.isAddiUnderReview({ id: 8, state: 'cancelled' })).toBeFalse();
    });

    it('confirma, envía la respuesta y recarga el pedido', async () => {
      const self = page(of({ status: 'kept', message: 'Ya cuenta' }), false);
      await self.answerAddi(late('rejected'), 'paid');
      expect(self.ordersService.answerAddiLatePayment).toHaveBeenCalledOnceWith(8, 'paid');
      expect(self.toastService.success).toHaveBeenCalledWith('Ya cuenta');
      expect(self.loadData).toHaveBeenCalled();
      expect(self.answeringAddi()).toBeNull();
    });

    it('sin confirmar no envía nada', async () => {
      const self = page(of({}), false);
      self.dialogService.confirm.and.resolveTo(false);
      await self.answerAddi(late('rejected'), 'returned');
      expect(self.ordersService.answerAddiLatePayment).not.toHaveBeenCalled();
    });
  });

  it('QUI-1360: dice qué se hizo con lo que el cliente pagó de más', () => {
    const self = page(of({}));
    const text = (done: object) => self.surplusResolutionText({ amount: 20000, at: '', ...done });
    expect(text({ kind: 'returned', method: 'cash' })).toBe(
      '$20000 de este pago se le devolvieron al cliente en efectivo.',
    );
    expect(text({ kind: 'returned', method: 'bank_transfer', reference: 'T-1' })).toBe(
      '$20000 de este pago se le devolvieron al cliente por transferencia (ref. T-1).',
    );
    expect(text({ kind: 'applied', order_id: 2, order_number: 'CR-2' })).toBe(
      '$20000 de este pago se abonaron a la venta CR-2.',
    );
    expect(text({ kind: 'applied', order_id: 5 })).toBe(
      '$20000 de este pago se abonaron después a esta venta.',
    );
  });
});

describe('OrderDetailsPageComponent — «Registrar Pago» con un solo método', () => {
  const pay = (response$: any, extra: Record<string, unknown> = {}) => {
    const self = Object.create(OrderDetailsPageComponent.prototype) as any;
    Object.assign(self, {
      orderId: '5',
      destroyRef: { onDestroy: () => () => undefined },
      order: signal<any>({ id: 5 }),
      isCreditOrder: signal(false),
      isManualPayPending: signal(false),
      isProcessingAction: signal(false),
      showPayModal: signal(true),
      payModalError: signal<unknown>(null),
      settingsFacade: { tipPolicy: signal({ manualEnabled: false }) },
      currencyService: { format: (n: number) => `$${n}` },
      toastService: jasmine.createSpyObj('toast', ['success', 'error']),
      loadData: jasmine.createSpy('loadData'),
      maybeOfferCloseTableAfterPayment: jasmine.createSpy('cerrarMesa'),
      saleTicket: { afterCharge: jasmine.createSpy('afterCharge').and.resolveTo(), trackPending: jasmine.createSpy('trackPending'), trackTransfer: jasmine.createSpy('trackTransfer'), recoverLostCharge: jasmine.createSpy('recoverLostCharge').and.returnValue((charge$: unknown) => charge$), attended: jasmine.createSpy('attended').and.returnValue(false) },
      ordersService: { flowPayOrder: jasmine.createSpy('flowPayOrder').and.returnValue(response$) },
    });
    self.onPaymentSubmitted({
      storePaymentMethodId: 9,
      methodType: 'cash_on_delivery',
      mode: 'contado',
      amount: 595,
      ...extra,
    });
    return self;
  };
  const rejection = () =>
    throwError(() =>
      Object.assign(new Error('x'), {
        errorCode: 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED',
        cause: {
          status: 400,
          error: {
            error_code: 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED',
            message: 'Este método no sirve para registrar este cobro.',
          },
        },
      }),
    );

  it('mientras un cobro está en curso no envía otro', () => {
    const self = pay(of({}));
    self.ordersService.flowPayOrder.calls.reset();
    self.isProcessingAction.set(true);
    self.onPaymentSubmitted({ storePaymentMethodId: 1, methodType: 'cash', mode: 'contado', amount: 595 });
    expect(self.ordersService.flowPayOrder).not.toHaveBeenCalled();
  });

  it('un cobro parcial sin respuesta se reintenta con la misma clave; otro monto lleva otra', () => {
    const self = pay(of({}));
    self.isManualPayPending.set(true);
    self.remainingBalance = signal(600);
    const flow = self.ordersService.flowPayOrder;
    flow.calls.reset();
    flow.and.returnValue(throwError(() => new Error('sin respuesta')));
    const partial = { storePaymentMethodId: 1, methodType: 'cash', mode: 'contado', amount: 200 };
    self.onPaymentSubmitted(partial);
    self.onPaymentSubmitted(partial);
    self.onPaymentSubmitted({ ...partial, amount: 300 });
    const keys = flow.calls.allArgs().map((args: any[]) => args[1].idempotency_key);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('si el saldo ya bajó, el mismo monto es otro cobro y lleva otra clave', () => {
    const self = pay(of({}));
    self.isManualPayPending.set(true);
    self.remainingBalance = signal(400);
    const flow = self.ordersService.flowPayOrder;
    flow.calls.reset();
    flow.and.returnValue(throwError(() => new Error('sin respuesta')));
    const half = { storePaymentMethodId: 1, methodType: 'cash', mode: 'contado', amount: 200 };
    self.onPaymentSubmitted(half);
    self.remainingBalance.set(200);
    self.onPaymentSubmitted(half);
    const keys = flow.calls.allArgs().map((args: any[]) => args[1].idempotency_key);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('la propina de «Registrar Pago» viaja aparte y dentro del monto cobrado', () => {
    const self = pay(of({}));
    self.isManualPayPending.set(true);
    self.remainingBalance = signal(50000);
    self.settingsFacade = { tipPolicy: signal({ manualEnabled: true, suggested: null }) };
    self.onPaymentSubmitted({
      storePaymentMethodId: 1, methodType: 'cash', mode: 'contado',
      amount: 55000, tip: 5000, tipType: 'fixed', tipValue: 5000, amountReceived: 55000,
    });
    expect(self.ordersService.flowPayOrder.calls.mostRecent().args[1]).toEqual(
      jasmine.objectContaining({ amount: 55000, tip_amount: 5000, amount_received: 55000 }),
    );
  });

  it('contra entrega no se anuncia como plata recibida', () => {
    const self = pay(of({ order: {}, payment: {}, payment_recorded: false }));
    expect(self.toastService.success).toHaveBeenCalledOnceWith('Queda por cobrar al entregar');
    expect(self.maybeOfferCloseTableAfterPayment).not.toHaveBeenCalled();
    expect(self.showPayModal()).toBeFalse();
    expect(self.loadData).toHaveBeenCalled();
  });

  it('un cobro real se anuncia como siempre', () => {
    const self = pay(of({ order: {}, payment: {} }));
    expect(self.toastService.success).toHaveBeenCalledOnceWith('Pago registrado exitosamente');
    expect(self.maybeOfferCloseTableAfterPayment).toHaveBeenCalled();
  });

  it('el rechazo solo habla de varios métodos si se eligieron varios', () => {
    expect(pay(rejection()).toastService.error.calls.mostRecent().args[0]).not.toMatch(/varios/i);
    const legs = [
      { storePaymentMethodId: 1, methodType: 'cash', amount: 95 },
      { storePaymentMethodId: 9, methodType: 'cash_on_delivery', amount: 500 },
    ];
    expect(pay(rejection(), { legs }).toastService.error.calls.mostRecent().args[0]).toMatch(/varios/i);
  });
});
