import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { Observable, Subject } from 'rxjs';

import { PoPaymentModalComponent } from './po-payment-modal.component';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { AiScanJobService } from '../../../../../../../core/services/ai-scan-job.service';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';

const buildCurrencyStub = () =>
  ({
    format: (n: number | string | null | undefined) =>
      `$${Number(n ?? 0).toFixed(2)}`,
    loadCurrency: () => undefined,
    // El app-input en modo moneda lee estas dos senales del servicio para
    // decidir separadores y decimales al escribir el valor (writeValue ->
    // currencyFormatForDisplay). Sin ellas el stub explota con
    // "currencyFormatStyle is not a function" en cuanto un FormControl de
    // dinero recibe setValue.
    currencyFormatStyle: () => 'comma_dot' as const,
    currencyDecimals: () => 2,
  }) as unknown as CurrencyFormatService;

/**
 * El modal lee storeSettings.settings()?.general?.timezone para fechar el pago.
 * Sin este stub, TestBed construye el facade real, que inyecta el Store de NgRx
 * y revienta con NG0201 al crear el componente: los 14 casos fallaban ahi, antes
 * de ejercitar una sola linea de logica del modal.
 */
const buildStoreSettingsStub = () =>
  ({
    settings: () => null,
  }) as unknown as StoreSettingsFacade;

const buildToastStub = () =>
  ({
    success: (_msg: string) => undefined,
    error: (_msg: string) => undefined,
  }) as unknown as ToastService;

/**
 * `AiScanJobService` doble (QUI-1020): la espera real se prueba en su propio
 * spec. `enqueueAndWait` devuelve el Subject que cada caso controla.
 */
let scanJob$: Subject<unknown>;
const aiScanJobsStub = {
  enqueueAndWait: jasmine.createSpy('enqueueAndWait'),
  resume: jasmine.createSpy('resume'),
};

/**
 * Contrato del PoPaymentModal unificado — refactor UX del OC detail.
 *
 * El modal ahora integra selector de modo + campos condicionales y dispatcha
 * `configurePaymentPlan` para los 4 modos (immediate, partial, deferred,
 * installments). Cubre reactividad del bridge (formTick), validez por modo
 * y contrato del PATCH backend.
 */
describe('PoPaymentModalComponent — payment plan unified modal', () => {
  let fixture: ComponentFixture<PoPaymentModalComponent>;
  let component: PoPaymentModalComponent;
  let http: HttpTestingController;

  const ORDER = {
    id: 1,
    total_amount: 1000,
    paid_amount: 0,
    payment_plan: null,
  };

  beforeEach(() => {
    scanJob$ = new Subject<unknown>();
    aiScanJobsStub.enqueueAndWait.calls.reset();
    aiScanJobsStub.enqueueAndWait.and.callFake(
      (_url: string, _body: unknown, opts?: { progress?: { onUploadStart?: () => void } }): Observable<unknown> => {
        opts?.progress?.onUploadStart?.();
        return scanJob$.asObservable();
      },
    );
    aiScanJobsStub.resume.calls.reset();
    aiScanJobsStub.resume.and.returnValue(null);
    TestBed.configureTestingModule({
      imports: [PoPaymentModalComponent],
      providers: [
        { provide: AiScanJobService, useValue: aiScanJobsStub },
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useFactory: buildCurrencyStub },
        { provide: ToastService, useFactory: buildToastStub },
        { provide: StoreSettingsFacade, useFactory: buildStoreSettingsStub },
      ],
    });
    fixture = TestBed.createComponent(PoPaymentModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('order', ORDER as any);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  function setMode(
    mode: 'immediate' | 'partial' | 'deferred' | 'installments',
  ): void {
    component.form.controls.mode.setValue(mode);
    fixture.detectChanges();
  }

  it('(a) initial mode es immediate', () => {
    expect(component.mode()).toBe('immediate');
  });

  it('(b) cambiar a "partial" actualiza mode() en el mismo tick', () => {
    setMode('partial');
    expect(component.mode()).toBe('partial');
  });

  it('(c) submit en immediate → PATCH /payment-plan con payment_plan=immediate', () => {
    setMode('immediate');
    component.submit();
    const req = http.expectOne(
      (r) =>
        r.method === 'PATCH' &&
        r.url === 'https://api.vendix.online/api/store/orders/purchase-orders/1/payment-plan',
    );
    expect(req.request.body).toEqual({ payment_plan: 'immediate' });
    req.flush({ data: { id: 1, payment_plan: 'immediate' } });
  });

  it('(d) submit en partial con down_payment → PATCH con payment_plan=partial + down_payment_amount', () => {
    setMode('partial');
    component.form.controls.downPayment.setValue(500);
    fixture.detectChanges();
    component.submit();
    const req = http.expectOne(
      (r) =>
        r.method === 'PATCH' &&
        r.url.endsWith('/purchase-orders/1/payment-plan'),
    );
    expect(req.request.body).toEqual({
      payment_plan: 'partial',
      down_payment_amount: 500,
    });
    req.flush({ data: { id: 1, payment_plan: 'partial' } });
  });

  it('(e) submit en deferred con due_date → PATCH con payment_plan=deferred + payment_due_date', () => {
    setMode('deferred');
    component.form.controls.dueDate.setValue('2099-01-15');
    fixture.detectChanges();
    component.submit();
    const req = http.expectOne(
      (r) =>
        r.method === 'PATCH' &&
        r.url.endsWith('/purchase-orders/1/payment-plan'),
    );
    expect(req.request.body).toEqual({
      payment_plan: 'deferred',
      payment_due_date: '2099-01-15',
    });
    req.flush({ data: { id: 1, payment_plan: 'deferred' } });
  });

  it('(f) submit en installments con N cuotas → PATCH con payment_installments', () => {
    setMode('installments');
    component.resetInstallments(2);
    fixture.detectChanges();
    component.submit();
    const req = http.expectOne(
      (r) =>
        r.method === 'PATCH' &&
        r.url.endsWith('/purchase-orders/1/payment-plan'),
    );
    const body = req.request.body as any;
    expect(body.payment_plan).toBe('installments');
    expect(Array.isArray(body.payment_installments)).toBe(true);
    expect(body.payment_installments.length).toBe(2);
    req.flush({ data: { id: 1, payment_plan: 'installments' } });
  });

  // ── Vista `pay` (POST /payments) ──
  // Re-create component with view='pay' for these cases.
  describe('vista pay — POST /payments', () => {
    beforeEach(() => {
      fixture = TestBed.createComponent(PoPaymentModalComponent);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('order', ORDER as any);
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('view', 'pay');
      fixture.detectChanges();
      http = TestBed.inject(HttpTestingController);
    });

    it('(g) view="pay" + amount > 0 → POST /payments con {amount, payment_date, payment_method}', () => {
      component.amountValue.set(500);
      fixture.detectChanges();
      component.submit();
      const req = http.expectOne(
        (r) =>
          r.method === 'POST' &&
          r.url.endsWith('/purchase-orders/1/payments'),
      );
      const body = req.request.body as any;
      expect(body.amount).toBe(500);
      expect(body.payment_method).toBe('cash');
      expect(typeof body.payment_date).toBe('string');
      req.flush({ data: { id: 99, amount: 500, payment_date: body.payment_date } });
    });

    it('escanear: encola por AiScanJobService con barra, resumeKey y statusUrl de la OC', () => {
      const file = new File(['x'], 'recibo.png', { type: 'image/png' });
      component.onScanFileSelected(file);

      expect(aiScanJobsStub.enqueueAndWait).toHaveBeenCalledTimes(1);
      const [url, , opts] = aiScanJobsStub.enqueueAndWait.calls.mostRecent().args;
      expect(url).toMatch(/\/purchase-orders\/1\/payments\/scan$/);
      expect(opts.resumeKey).toBe('po_payment_receipt:1');
      expect(opts.statusUrl('5')).toMatch(/\/purchase-orders\/1\/payments\/scan\/5$/);
      expect(opts.progress).toBe(component.aiProgress);
      expect(component.isScanning()).toBe(true);
      expect(component.aiProgress.phase()).toBe('uploading');

      scanJob$.next({ amount: 300, payment_method: 'cash', confidence: 90 });
      expect(component.amountValue()).toBe(300);
      expect(component.scanConfidence()).toBe(90);
      expect(component.isScanning()).toBe(false);
    });

    it('si el escaneo falla conserva el archivo y permite reintentar sin volver a subirlo', () => {
      const file = new File(['x'], 'recibo.png', { type: 'image/png' });
      component.onScanFileSelected(file);
      scanJob$.error(new Error('boom'));

      expect(component.isScanning()).toBe(false);
      expect(component.scanConfidence()).toBeNull();
      expect(component.scannedFile()).toBe(file);

      scanJob$ = new Subject<unknown>();
      component.retryScan();
      expect(aiScanJobsStub.enqueueAndWait).toHaveBeenCalledTimes(2);
      expect(component.isScanning()).toBe(true);
    });

    describe('lectura retomada sin archivo', () => {
      const el = () => fixture.nativeElement as HTMLElement;

      function openWithResumedScan(): void {
        aiScanJobsStub.resume.and.returnValue(scanJob$.asObservable());
        // Re-open so the modal tries to resume.
        fixture.componentRef.setInput('isOpen', false);
        fixture.detectChanges();
        fixture.componentRef.setInput('isOpen', true);
        fixture.detectChanges();
        scanJob$.next({ amount: 300, payment_method: 'cash', confidence: 90 });
        fixture.detectChanges();
      }

      it('sin archivo no promete adjuntar y avisa que hay que volver a adjuntarlo', () => {
        openWithResumedScan();
        expect(component.scannedFile()).toBeNull();
        expect(component.amountValue()).toBe(300);
        expect(component.needsReattach()).toBeTrue();
        expect(el().querySelector('[data-testid="po-scan-attach-note"]')).toBeNull();
        expect(
          el().querySelector('[data-testid="po-scan-reattach-warning"]')?.textContent,
        ).toContain('el archivo no se conserva al recargar');
      });

      it('al adjuntar el archivo no vuelve a escanear y el documento viaja con el pago', () => {
        openWithResumedScan();
        const file = new File(['x'], 'recibo.png', { type: 'image/png' });
        component.onScanFileSelected(file);
        fixture.detectChanges();

        expect(aiScanJobsStub.enqueueAndWait).not.toHaveBeenCalled();
        expect(component.scannedFile()).toBe(file);
        expect(component.needsReattach()).toBeFalse();
        expect(component.scanConfidence()).toBe(90);
        expect(el().querySelector('[data-testid="po-scan-reattach-warning"]')).toBeNull();
        expect(
          el().querySelector('[data-testid="po-scan-attach-note"]')?.textContent,
        ).toContain('El documento se adjuntará al pago.');
      });
    });

    it('(h) view="pay" + amount > remaining → no dispatch (isPayValid=false)', () => {
      component.amountValue.set(5000); // > total=1000
      fixture.detectChanges();
      component.submit();
      http.expectNone((r) => r.url.includes('/payments'));
    });

    it('(i) presetAmount/presetDate pre-llenan amount y payment_date al abrir', () => {
      fixture = TestBed.createComponent(PoPaymentModalComponent);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('order', ORDER as any);
      fixture.componentRef.setInput('isOpen', true);
      fixture.componentRef.setInput('view', 'pay');
      fixture.componentRef.setInput('presetAmount', 800);
      fixture.componentRef.setInput('presetDate', '2026-09-17');
      fixture.detectChanges();
      // resetForm() corre en el effect de isOpen → open, pre-llenó con preset.
      expect(component.amountValue()).toBe(800);
      expect(component.paymentDate()).toBe('2026-09-17');
      http.verify();
    });

    /**
     * Camino triste legible. `isPayValid()` apaga el submit con "a > 0 &&
     * a <= remaining", pero hasta ahora solo el techo se explicaba: un monto
     * en cero o negativo dejaba el botón muerto sin decir por qué. El piso
     * coincide con lo que el servidor rechaza desde RegisterPaymentDto
     * (Min 0.01, commit 2762dd995): cero incluido, no solo los negativos.
     */
    const errorTexts = (): string[] =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('p.text-destructive'),
      ).map((el) => (el.textContent ?? '').trim());

    it('(k) amount negativo → explica el piso y no dispara POST', () => {
      component.amountValue.set(-5000);
      fixture.detectChanges();

      expect(errorTexts()).toContain('El monto debe ser mayor que cero.');
      component.submit();
      http.expectNone((r) => r.url.includes('/payments'));
    });

    it('(l) amount en cero → mismo mensaje: cero tampoco es un pago válido', () => {
      component.amountValue.set(0);
      fixture.detectChanges();

      expect(errorTexts()).toContain('El monto debe ser mayor que cero.');
      component.submit();
      http.expectNone((r) => r.url.includes('/payments'));
    });

    it('(m) amount > pendiente → sigue explicando el techo, y solo el techo', () => {
      component.amountValue.set(5000); // > total=1000
      fixture.detectChanges();

      expect(errorTexts()).toContain('El monto no puede superar el saldo pendiente.');
      expect(errorTexts()).not.toContain('El monto debe ser mayor que cero.');
    });

    it('(n) amount válido → ningún mensaje de monto', () => {
      component.amountValue.set(500);
      fixture.detectChanges();

      expect(errorTexts()).not.toContain('El monto debe ser mayor que cero.');
      expect(errorTexts()).not.toContain('El monto no puede superar el saldo pendiente.');
    });
    it('(j) toggle interno entre vistas: setView("plan") cambia activeView()', () => {
      expect(component.activeView()).toBe('pay');
      component.setView('plan');
      expect(component.activeView()).toBe('plan');
      component.setView('pay');
      expect(component.activeView()).toBe('pay');
      http.verify();
    });
  });
});
/**
 * QUI-714 — pago por cuota. Plan de 5 cuotas de $250 sobre una orden de
 * $1.250: la #1 ya está pagada y la #3 tiene un abono de $100.
 */
describe('PoPaymentModalComponent — pago por cuota (QUI-714)', () => {
  let fixture: ComponentFixture<PoPaymentModalComponent>;
  let component: PoPaymentModalComponent;
  let http: HttpTestingController;

  const ORDER = { id: 7, total_amount: 1250, paid_amount: 350, payment_plan: 'installments' };
  const SCHEDULES = [
    { id: 13, scheduled_date: '2026-11-20T00:00:00.000Z', amount: '250.00', paid_amount: '0.00', status: 'planned' },
    { id: 10, scheduled_date: '2026-08-20T00:00:00.000Z', amount: '250.00', paid_amount: '250.00', status: 'paid' },
    { id: 11, scheduled_date: '2026-09-20T00:00:00.000Z', amount: '250.00', paid_amount: '0.00', status: 'materialized' },
    { id: 12, scheduled_date: '2026-10-20T00:00:00.000Z', amount: '250.00', paid_amount: '100.00', status: 'partial' },
    { id: 14, scheduled_date: '2026-12-20T00:00:00.000Z', amount: '250.00', paid_amount: '0.00', status: 'planned' },
  ];

  const open = (inputs: Record<string, unknown> = {}) => {
    fixture = TestBed.createComponent(PoPaymentModalComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('order', ORDER as any);
    fixture.componentRef.setInput('view', 'pay');
    fixture.componentRef.setInput('schedules', SCHEDULES as any);
    for (const [k, v] of Object.entries(inputs)) fixture.componentRef.setInput(k, v);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
  };

  const submitAndCaptureBody = (): any => {
    component.submit();
    const req = http.expectOne(
      (r) => r.method === 'POST' && r.url.endsWith('/purchase-orders/7/payments'),
    );
    const body = req.request.body;
    req.flush({ data: { id: 99 } });
    return body;
  };

  const text = (selector: string): string =>
    ((fixture.nativeElement as HTMLElement).querySelector(selector)?.textContent ?? '')
      .replace(/\s+/g, ' ')
      .trim();

  beforeEach(() => {
    aiScanJobsStub.resume.calls.reset();
    aiScanJobsStub.resume.and.returnValue(null);
    TestBed.configureTestingModule({
      imports: [PoPaymentModalComponent],
      providers: [
        { provide: AiScanJobService, useValue: aiScanJobsStub },
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: CurrencyFormatService, useFactory: buildCurrencyStub },
        { provide: ToastService, useFactory: buildToastStub },
        { provide: StoreSettingsFacade, useFactory: buildStoreSettingsStub },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('lista solo las cuotas que aún se deben, en orden del plan, con su número y saldo', () => {
    open();

    expect(component.pendingSchedules().map((s) => [s.id, s.number, s.balance])).toEqual([
      [11, 2, 250],
      [12, 3, 150],
      [13, 4, 250],
      [14, 5, 250],
    ]);
    const picker = text('[data-testid="po-schedule-picker"]');
    expect(picker).toContain('Cuota #3 · 20/10/2026');
    expect(picker).toContain('Saldo $150.00');
    expect(picker).toContain('(abonado $100.00)');
    expect(picker).not.toContain('Cuota #1');
  });

  it('elegir varias cuotas propone la suma de sus saldos y las envía en allocations', () => {
    open();

    component.toggleSchedule(11);
    component.toggleSchedule(12);
    fixture.detectChanges();

    expect(component.amountValue()).toBe(400);
    const body = submitAndCaptureBody();
    expect(body.amount).toBe(400);
    expect(body.allocations).toEqual([
      { payment_schedule_id: 11, amount: 250 },
      { payment_schedule_id: 12, amount: 150 },
    ]);
    expect(body.payment_schedule_id).toBeUndefined();
  });

  it('el ícono «Pagar» de una cuota llega con esa cuota elegida y su saldo', () => {
    open({ presetScheduleId: 12, presetAmount: 150, presetDate: '2026-10-20' });

    expect(component.isScheduleSelected(12)).toBeTrue();
    expect(component.amountValue()).toBe(150);
    expect(submitAndCaptureBody().allocations).toEqual([
      { payment_schedule_id: 12, amount: 150 },
    ]);
  });

  it('abono parcial: un monto menor al saldo abona la cuota sin darla por pagada', () => {
    open();

    component.toggleSchedule(11);
    component.amountValue.set(100);
    fixture.detectChanges();

    expect(text('[data-testid="po-schedule-applied-11"]')).toBe('Abona $100.00');
    expect(submitAndCaptureBody().allocations).toEqual([
      { payment_schedule_id: 11, amount: 100 },
    ]);
  });

  it('lo que sobra de la cuota elegida se muestra en la SIGUIENTE, no en la más antigua', () => {
    open();

    component.toggleSchedule(12);
    component.amountValue.set(400);
    fixture.detectChanges();

    expect(text('[data-testid="po-schedule-applied-12"]')).toBe('Paga $150.00');
    expect(text('[data-testid="po-schedule-applied-13"]')).toBe('Paga $250.00');
    expect(text('[data-testid="po-schedule-applied-11"]')).toBe('');
    expect(submitAndCaptureBody().allocations).toEqual([
      { payment_schedule_id: 12, amount: 150 },
    ]);
  });

  it('sin elegir cuotas es un pago general: va a las más antiguas y no envía cuotas', () => {
    open();

    component.amountValue.set(300);
    fixture.detectChanges();

    expect(text('[data-testid="po-schedule-applied-11"]')).toBe('Paga $250.00');
    expect(text('[data-testid="po-schedule-applied-12"]')).toBe('Abona $50.00');
    const body = submitAndCaptureBody();
    expect(body.allocations).toBeUndefined();
    expect(body.payment_schedule_id).toBeUndefined();
  });

  it('soltar la única cuota elegida vuelve a pago general sin cambiar el monto', () => {
    open();

    component.toggleSchedule(11);
    component.toggleSchedule(11);

    expect(component.selectedScheduleIds().size).toBe(0);
    expect(component.amountValue()).toBe(250);
  });

  it('al elegir una cuota, el campo «Monto» de la pantalla muestra el saldo propuesto', () => {
    open();
    const input = (): HTMLInputElement =>
      (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="po-amount-input"]',
      ) as HTMLInputElement;

    component.toggleSchedule(12);
    fixture.detectChanges();
    expect(input().value).toBe('150');

    component.toggleSchedule(13);
    fixture.detectChanges();
    expect(input().value).toBe('400');
  });

  it('409 «cuota ya pagada»: muestra el mensaje del servidor y el modal sigue abierto', () => {
    const toast = TestBed.inject(ToastService);
    const errorSpy = spyOn(toast, 'error');
    const successSpy = spyOn(toast, 'success');
    open({ presetScheduleId: 12, presetAmount: 150, presetDate: '2026-10-20' });
    let closed = false;
    let saved = false;
    component.close.subscribe(() => (closed = true));
    component.saved.subscribe(() => (saved = true));
    const msg =
      'La cuota #3 (vence 20/10/2026) ya está pagada. Actualiza la orden para ver su estado y vuelve a registrar el pago.';

    component.submit();
    http
      .expectOne((r) => r.method === 'POST' && r.url.endsWith('/purchase-orders/7/payments'))
      .flush(
        { success: false, message: msg, statusCode: 409 },
        { status: 409, statusText: 'Conflict' },
      );

    expect(errorSpy).toHaveBeenCalledWith(msg);
    expect(successSpy).not.toHaveBeenCalled();
    expect(component.saving()).toBeFalse();
    expect(closed).toBeFalse();
    expect(saved).toBeFalse();
  });

  it('un padre sin cuotas conserva el contrato anterior: payment_schedule_id', () => {
    open({ schedules: [], presetScheduleId: 12, presetAmount: 150 });

    expect(fixture.nativeElement.querySelector('[data-testid="po-schedule-picker"]')).toBeNull();
    const body = submitAndCaptureBody();
    expect(body.payment_schedule_id).toBe(12);
    expect(body.allocations).toBeUndefined();
  });
});
