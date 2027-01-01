import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { Injector, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ToastService } from '../../shared/components/toast/toast.service';
import { SaleTicketAutoPrintService } from '../../private/modules/store/pos/services/sale-ticket-auto-print.service';
import { VexApiService } from '../../private/modules/store/vex/services/vex-api.service';
import { PanelVoicePreferencesService } from '../services/panel-voice-preferences.service';
import { StreamTicketService } from '../services/stream-ticket.service';
import { VexiApiService } from '../services/vexi-api.service';
import { VexiVoicePipelineService } from '../services/vexi-voice-pipeline.service';
import { VexiVoiceSafetyService } from '../services/vexi-voice-safety.service';
import { printChargeTicket } from './charge-ticket.util';

describe('Ticket de un cobro aprobado desde Vexi o Vex', () => {
  let afterCharge: jasmine.Spy;
  let trackPending: jasmine.Spy;
  let trackTransfer: jasmine.Spy;
  let warnLostApproval: jasmine.Spy;
  let http: HttpTestingController;
  const output = JSON.stringify({ ok: true, ticket_cobro: { order_id: 7, payment_id: 10 } });

  /** La impresión se carga aparte: se espera a la llamada. */
  const printed = () =>
    new Promise<void>((resolve) => afterCharge.and.callFake(async () => resolve()));

  beforeEach(() => {
    afterCharge = jasmine.createSpy('afterCharge').and.resolveTo();
    trackPending = jasmine.createSpy('trackPending');
    trackTransfer = jasmine.createSpy('trackTransfer');
    warnLostApproval = jasmine.createSpy('warnLostApproval').and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge, trackPending, trackTransfer, warnLostApproval } },
        { provide: StreamTicketService, useValue: {} },
        { provide: VexiVoiceSafetyService, useValue: {} },
        { provide: VexiVoicePipelineService, useValue: {} },
        { provide: PanelVoicePreferencesService, useValue: { mode: () => 'auto' } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  const flush = (path: string, data: unknown) =>
    http.expectOne((r) => r.url.endsWith(path)).flush({ data });

  it('lee ticket_cobro del resultado, directo o dentro de data', async () => {
    const injector = TestBed.inject(Injector);
    await printChargeTicket(injector, output);
    await printChargeTicket(injector, { data: { ticket_cobro: { order_id: 8, await_payment: true } } });
    expect(afterCharge.calls.allArgs()).toEqual([
      [7, { paymentId: 10 }],
      [8, { paymentId: undefined, awaitPayment: true }],
    ]);
  });

  it('una transferencia que espera al banco queda en seguimiento en este equipo', async () => {
    const ticket = { order_id: 7, payment_id: 10, awaiting_transfer: true };
    await printChargeTicket(TestBed.inject(Injector), { ticket_cobro: ticket });
    expect(trackTransfer).toHaveBeenCalledOnceWith(7, ticket);
    await printChargeTicket(TestBed.inject(Injector), output);
    expect(trackTransfer).toHaveBeenCalledTimes(1);
  });

  it('un cobro como venta del POS espera su factura aunque lleve domicilio', async () => {
    await printChargeTicket(TestBed.inject(Injector), { ticket_cobro: { order_id: 7, invoices_now: true } });
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: undefined, invoicesNow: true });
  });

  it('si la impresión no carga, avisa que el ticket no salió', async () => {
    const warning = jasmine.createSpy('warning');
    const injector = Injector.create({
      providers: [
        { provide: SaleTicketAutoPrintService, useFactory: () => { throw new Error('sin red'); }, deps: [] },
        { provide: ToastService, useValue: { warning } },
      ],
    });
    await printChargeTicket(injector, output);
    expect(warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('el ticket no se imprimió'));
  });

  it('sin ticket_cobro, o con texto suelto, no imprime', async () => {
    const injector = TestBed.inject(Injector);
    for (const value of ['{"order_id":7}', 'Orden 7 pagada', null, undefined, {}]) {
      await printChargeTicket(injector, value);
    }
    expect(afterCharge).not.toHaveBeenCalled();
  });

  it('lee tickets_cobro en la raíz, en data o como texto, uno por orden', async () => {
    const injector = TestBed.inject(Injector);
    const batch = [{ order_id: 7, await_payment: true }, { order_id: 8 }, { order_id: 7 }];
    for (const value of [
      { tickets_cobro: batch },
      { data: { tickets_cobro: batch } },
      JSON.stringify({ tickets_cobro: batch }),
      JSON.stringify({ data: { tickets_cobro: batch } }),
    ]) {
      afterCharge.calls.reset();
      await printChargeTicket(injector, value);
      expect(afterCharge.calls.allArgs()).toEqual([
        [7, { paymentId: undefined, awaitPayment: true }],
        [8, { paymentId: undefined }],
      ]);
    }
  });

  it('dos cuentas de una misma orden salen las dos; el mismo pago, una vez', async () => {
    const injector = TestBed.inject(Injector);
    await printChargeTicket(injector, {
      tickets_cobro: [
        { order_id: 7, payment_id: 10 },
        { order_id: 7, payment_id: 11 },
        { order_id: 7, payment_id: 10 },
        { order_id: 8, await_payment: true, dispatch: false },
        { order_id: 9, await_payment: true, route: 'close' },
        { order_id: 10, invoice: false },
      ],
    });
    expect(afterCharge.calls.allArgs()).toEqual([
      [7, { paymentId: 10 }],
      [7, { paymentId: 11 }],
      [8, { paymentId: undefined, awaitPayment: true, dispatch: false }],
      [9, { paymentId: undefined, awaitPayment: true, route: 'close' }],
      [10, { paymentId: undefined, invoice: false }],
    ]);
  });

  it('un pago en línea por confirmar se sigue hasta aprobarse; sin id de pago, nada', async () => {
    const injector = TestBed.inject(Injector);
    await printChargeTicket(injector, {
      tickets_cobro: [
        { order_id: 7, payment_id: 10, pending: true },
        { order_id: 8, pending: true },
      ],
    });
    expect(trackPending.calls.allArgs()).toEqual([[7, 10, { invoice: undefined }]]);
    expect(afterCharge).not.toHaveBeenCalled();
  });

  it('aprobar en Vexi saca el ticket', async () => {
    const done = printed();
    TestBed.inject(VexiApiService).applyConfirmation('pay_order', {}, 't').subscribe();
    flush('/store/vexi/confirmations/apply', { tool: 'pay_order', output });
    await done;
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10 });
  });

  it('aprobar por voz en Vexi saca el ticket', async () => {
    const done = printed();
    TestBed.inject(VexiApiService).applyVoiceProposal('s', 'p').subscribe();
    flush('/store/vexi/voice/confirmations/apply', { output });
    await done;
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10 });
  });

  it('un paso de un plan de Vex saca el ticket', async () => {
    const done = printed();
    TestBed.inject(VexApiService)
      .applyConfirmation({ conversationId: 1, planId: 'p', stepId: 's', planToken: 't' })
      .subscribe();
    flush('/store/vex/confirmations/apply', { output });
    await done;
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10 });
  });

  it('una acción suelta de Vex saca el ticket', async () => {
    const done = printed();
    TestBed.inject(VexApiService).applyStepConfirmation('pay_order', {}, 't', 1).subscribe();
    flush('/store/vexi/confirmations/apply', { output });
    await done;
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10 });
  });

  it('aprobar un lote de Vex saca un ticket por cobro; sin cobros, ninguno', async () => {
    const api = TestBed.inject(VexApiService);
    api.approveBatch('b1', ['s1']).subscribe();
    flush('/batches/b1/approve', { batch: {}, replayed: false });
    const done = new Promise<void>((resolve) =>
      afterCharge.and.callFake(async () => {
        if (afterCharge.calls.count() === 2) resolve();
      }),
    );
    api.approveBatch('b2', ['s1', 's2']).subscribe();
    flush('/batches/b2/approve', {
      batch: {},
      replayed: false,
      tickets_cobro: [{ order_id: 7, await_payment: true }, { order_id: 8, await_payment: true }],
    });
    await done;
    expect(afterCharge.calls.allArgs().map(([id]) => id)).toEqual([7, 8]);
    expect(afterCharge.calls.mostRecent().args[1].awaitPayment).toBeTrue();
  });

  describe('se perdió la respuesta de la aprobación', () => {
    const lose = (path: string, status = 504) =>
      http.expectOne((r) => r.method === 'POST' && r.url.endsWith(path)).flush({ message: 'x' }, { status, statusText: 'x' });
    const ignore = { error: () => undefined };

    it('el lote de Vex quedó aplicado: saca los tickets que guardó cada paso', async () => {
      const done = printed();
      TestBed.inject(VexApiService).approveBatch('b1', ['s1', 's2']).subscribe(ignore);
      lose('/batches/b1/approve');
      flush('/batches/b1', { status: 'applied', steps: [{ step_id: 's1' }, { step_id: 's2', tickets_cobro: [{ order_id: 7 }] }] });
      await done;
      // Con la hora: si otro equipo aprobó antes el mismo lote, su ticket no se repite.
      expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: undefined, uncertain: true, since: jasmine.any(Number) });
    });

    it('un abono de cartera y dos cuentas de una misma orden salen sin comparar la hora', async () => {
      const tickets_cobro = [
        { order_id: 7, invoice: false },
        { order_id: 8, payment_id: 1 },
        { order_id: 8, payment_id: 2 },
      ];
      await printChargeTicket(TestBed.inject(Injector), { tickets_cobro }, 123);
      expect(afterCharge.calls.allArgs()).toEqual([
        [7, { paymentId: undefined, invoice: false }],
        [8, { paymentId: 1 }],
        [8, { paymentId: 2 }],
      ]);
    });

    it('el comprobante quedó aplicado: saca el ticket de su venta', async () => {
      const done = printed();
      TestBed.inject(VexApiService).applyPaymentCheck(3, 'order_payment:10').subscribe(ignore);
      lose('/store/payment-checks/3/apply');
      flush('/store/payment-checks/3', {
        outcome: 'answered',
        applied_to: { payment_ref: 'order_payment:10' },
        ticket_cobro: { order_id: 7, payment_id: 10 },
      });
      await done;
      expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10, uncertain: true, since: jasmine.any(Number) });
    });

    it('una acción suelta avisa que se revise; un rechazo no', async () => {
      const api = TestBed.inject(VexiApiService);
      api.applyConfirmation('pay_order', {}, 't').subscribe(ignore);
      lose('/store/vexi/confirmations/apply', 409);
      const warned = new Promise<void>((resolve) => warnLostApproval.and.callFake(async () => resolve()));
      api.applyConfirmation('pay_order', {}, 't').subscribe(ignore);
      lose('/store/vexi/confirmations/apply');
      await warned;
      expect(warnLostApproval).toHaveBeenCalledTimes(1);
      expect(afterCharge).not.toHaveBeenCalled();
    });
  });

  it('validar la transferencia en la tarjeta de Vex saca el ticket', async () => {
    const done = printed();
    TestBed.inject(VexApiService).applyPaymentCheck(3, 'order_payment:10').subscribe();
    flush('/store/payment-checks/3/apply', { ticket_cobro: { order_id: 7, payment_id: 10 } });
    await done;
    expect(afterCharge).toHaveBeenCalledOnceWith(7, { paymentId: 10 });
  });
});
