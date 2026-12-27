import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { Observable, Subject, of } from 'rxjs';

import { WithholdingTaxService } from '../../../../withholding-tax/services/withholding-tax.service';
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
    warning: (_msg: string) => undefined,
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
  let getPurchaseNotice: jasmine.Spy;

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
    getPurchaseNotice = jasmine
      .createSpy('getPurchaseNotice')
      .and.returnValue(of({ status: 'none', amount: 0, paid_on_document: 0, paid_on_order: 0, purchase_balance: 0, payment_deductions: [], has_adjustments: false, only_withholding_left: false }));
    TestBed.configureTestingModule({
      imports: [PoPaymentModalComponent],
      providers: [
        { provide: WithholdingTaxService, useValue: { getPurchaseNotice } },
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

  it('QUI-1421: propone lo que se puede pagar, sin lo castigado', () => {
    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('order', {
      ...ORDER,
      paid_amount: 100,
      written_off_amount: 500,
    });
    fixture.componentRef.setInput('view', 'pay');
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();

    expect(component.amountValue()).toBe(400);
    expect(component.isPayValid()).toBeTrue();
    expect(fixture.nativeElement.textContent).toContain('Castigado: $500.00');
    component.amountValue.set(401);
    expect(component.isPayValid()).toBeFalse();
  });

  it('QUI-1421: con la cuenta castigada y mercancía por llegar explica por qué no se paga', () => {
    fixture.componentRef.setInput('order', {
      ...ORDER,
      written_off_amount: 500,
      payable_written_off: true,
    });
    fixture.componentRef.setInput('view', 'pay');
    fixture.detectChanges();
    const notice = () =>
      fixture.nativeElement.querySelector('[data-testid="po-awaiting-reception"]')
        ?.textContent ?? '';

    component.amountValue.set(500);
    fixture.detectChanges();
    expect(notice()).toContain('cuando lo recibas');
    expect(component.isPayValid()).toBeFalse();

    // Un abono desde el plan también se rechaza; una fecha para el saldo no.
    component.setView('plan');
    component.form.controls.mode.setValue('partial');
    component.form.controls.downPayment.setValue(100);
    fixture.detectChanges();
    expect(notice()).toContain('cuando lo recibas');
    expect(component.isPlanValid()).toBeFalse();
    component.form.controls.mode.setValue('deferred');
    component.form.controls.dueDate.setValue('2099-01-20');
    fixture.detectChanges();
    expect(component.isPlanValid()).toBeTrue();
  });

  it('QUI-1422: avisa la retención y no cambia el monto propuesto', () => {
    const notice = () =>
      fixture.nativeElement.querySelector('[data-testid="purchase-withholding-notice"]')
        ?.textContent ?? '';
    // En el plan solo el abono saca dinero.
    expect(notice()).toBe('');
    expect(getPurchaseNotice).not.toHaveBeenCalled();
    getPurchaseNotice.and.returnValue(
      of({ status: 'practiced', amount: 107, paid_on_document: 0, paid_on_order: 0, purchase_balance: 1000, payment_deductions: [], has_adjustments: false, only_withholding_left: false }),
    );
    setMode('partial');
    fixture.detectChanges();
    expect(notice()).toContain('$107.00');

    component.setView('pay');
    fixture.detectChanges();
    fixture.detectChanges();
    expect(getPurchaseNotice).toHaveBeenCalledWith('purchase_order', 1);
    expect(notice()).toContain('págale $893.00');
    expect(component.amountValue()).toBe(1000);
    expect(component.isPayValid()).toBeTrue();

    fixture.componentRef.setInput('isOpen', false);
    fixture.detectChanges();
    expect(notice()).toBe('');
  });

  it('QUI-1422: el abono del plan no promete descontar; el pago sí', () => {
    getPurchaseNotice.and.returnValue(
      of({ status: 'late', amount: 107, paid_on_document: 0, paid_on_order: 0, purchase_balance: 1000, payment_deductions: [{ amount: 50, own: false }, { amount: 107, own: true }], has_adjustments: false, only_withholding_left: false }),
    );
    const notice = () =>
      fixture.nativeElement.querySelector('[data-testid="purchase-withholding-notice"]')
        ?.textContent ?? '';
    setMode('partial');
    fixture.detectChanges();
    expect(notice()).toContain('Este abono no la descuenta');
    expect(notice()).toContain('Este abono no las descuenta');
    expect(notice()).not.toContain('se descuentan');

    component.setView('pay');
    fixture.detectChanges();
    expect(notice()).toContain('se descuentan $157.00 en total y salen $843.00');

    // Con la cuenta castigada y mercancía por llegar no se puede pagar.
    fixture.componentRef.setInput('order', { ...ORDER, payable_written_off: true });
    fixture.detectChanges();
    expect(component.awaitingReception()).toBeTrue();
    expect(notice()).toBe('');
  });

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

  // QUI-713 — mismo defecto que el paso Pago del wizard: CUOTAS no se
  // autorrellena al borrarlo. Se usa el `<input>` real del template.
  describe('QUI-713 — campo CUOTAS del plan', () => {
    function openInstallments(): HTMLInputElement {
      const btn = fixture.nativeElement.querySelector(
        'button[aria-label="Crédito con cuotas"]',
      ) as HTMLButtonElement;
      btn.click();
      fixture.detectChanges();
      const el = fixture.nativeElement.querySelector(
        'input.po-installments-input',
      ) as HTMLInputElement;
      expect(el).withContext('input CUOTAS').not.toBeNull();
      return el;
    }

    function fire(el: HTMLInputElement, value: string, kind: 'input' | 'change'): void {
      el.value = value;
      el.dispatchEvent(new Event(kind));
      fixture.detectChanges();
    }

    it('borrar CUOTAS y teclear 4 deja 4 cuotas (no 14)', () => {
      const el = openInstallments();
      expect(el.value).toBe('2');
      fire(el, '', 'input');
      expect(el.value).toBe('');
      expect(component.installmentsArray.length).toBe(2);
      fire(el, '4', 'input');
      expect(component.installmentsArray.length).toBe(2);
      fire(el, '4', 'change');
      expect(el.value).toBe('4');
      expect(component.installmentsArray.length).toBe(4);
    });

    it('confirmar vacío o no numérico conserva el valor; 0 y decimales se normalizan', () => {
      const el = openInstallments();
      fire(el, '', 'change');
      expect(el.value).toBe('2');
      expect(component.installmentsArray.length).toBe(2);
      fire(el, 'abc', 'change');
      expect(el.value).toBe('2');
      fire(el, '0', 'change');
      expect(el.value).toBe('1');
      expect(component.installmentsArray.length).toBe(1);
      fire(el, '3.7', 'change');
      expect(el.value).toBe('3');
      expect(component.installmentsArray.length).toBe(3);
    });

    it('confirmar el mismo número no borra cuotas editadas a mano', () => {
      const el = openInstallments();
      const amount = component.installmentsArray.at(0).controls['amount'];
      amount.setValue(123);
      fire(el, '', 'change');
      fire(el, '2', 'change');
      expect(component.installmentsArray.at(0).controls['amount']).toBe(amount);
      expect(amount.value).toBe(123);
    });

    it('Enter recalcula el plan sin perder el foco y el change posterior es no-op', () => {
      const el = openInstallments();
      const reset = spyOn(component, 'resetInstallments').and.callThrough();
      el.focus();
      el.value = '5';
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      fixture.detectChanges();
      expect(document.activeElement).toBe(el);
      expect(el.value).toBe('5');
      expect(component.installmentsArray.length).toBe(5);
      expect(reset).toHaveBeenCalledTimes(1);
      const rows = [...component.installmentsArray.controls];

      fire(el, el.value, 'change');
      expect(reset).toHaveBeenCalledTimes(1);
      expect(component.installmentsArray.controls).toEqual(rows);
    });

    it('un negativo en CUOTAS queda en 1 cuota', () => {
      const el = openInstallments();
      fire(el, '-3', 'change');
      expect(el.value).toBe('1');
      expect(component.installmentsArray.length).toBe(1);
    });

    it('reparte con residuo en la última cuota: total 100 en 7 cuotas suma exactamente 100', () => {
      fixture.componentRef.setInput('order', { ...ORDER, total_amount: 100 } as any);
      setMode('installments');
      component.resetInstallments(7);
      fixture.detectChanges();
      const amounts = component.installmentsArray.controls.map((g) =>
        Number(g.controls['amount'].value),
      );
      expect(amounts.length).toBe(7);
      expect(amounts.slice(0, 6).every((a) => a === 14.29)).toBeTrue();
      expect(amounts[6]).toBe(14.26);
      expect(Math.round(amounts.reduce((s, a) => s + a, 0) * 100)).toBe(10000);
      expect(component.installmentsBalanced()).toBeTrue();
    });

    it('total 1,00 en 150 cuotas cuadra pero deja cuotas < 0,01: el plan no es válido', () => {
      fixture.componentRef.setInput('order', { ...ORDER, total_amount: 1 } as any);
      setMode('installments');
      component.resetInstallments(150);
      fixture.detectChanges();
      const amounts = component.installmentsArray.controls.map((g) =>
        Number(g.controls['amount'].value),
      );
      expect(amounts[149]).toBeLessThan(0.01);
      expect(component.installmentsBalanced()).toBeTrue();
      expect(component.isPlanValid()).toBeFalse();
      component.submit();
      http.expectNone((r) => r.url.endsWith('/payment-plan'));

      component.resetInstallments(100);
      fixture.detectChanges();
      expect(component.isPlanValid()).toBeTrue();
    });

    it('«+ Agregar cuota» con monto 0: el plan cuadra, «Guardar Plan» se deshabilita y se dice por qué', () => {
      openInstallments();
      const warning = () =>
        fixture.nativeElement.querySelector('[data-testid="po-installment-min-warning"]') as HTMLElement | null;
      const saveBtn = () =>
        fixture.nativeElement.querySelector('[data-testid="po-submit-plan"] button') as HTMLButtonElement;
      expect(warning()).toBeNull();
      expect(saveBtn().disabled).toBeFalse();

      (fixture.nativeElement.querySelector('button.po-add') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(component.installmentsArray.length).toBe(3);
      expect(component.installmentsBalanced()).toBeTrue();
      expect(saveBtn().disabled).toBeTrue();
      expect(warning()?.textContent).toContain('hay cuotas menores a 0,01');

      component.removeInstallment(2);
      fixture.detectChanges();
      expect(warning()).toBeNull();
      expect(saveBtn().disabled).toBeFalse();
    });

    describe('Guardar Plan en el mismo clic que confirma CUOTAS', () => {
      const pointerDown = () =>
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      const planRequests = () =>
        http.match((r) => r.url.endsWith('/purchase-orders/1/payment-plan'));
      /** Botón real «Guardar Plan»: ejercita su `[disabled]` y el `(clicked)` del template. */
      const clickSave = () => {
        const btn = fixture.nativeElement.querySelector(
          '[data-testid="po-submit-plan"] button',
        ) as HTMLButtonElement;
        expect(btn).withContext('botón Guardar Plan').not.toBeNull();
        expect(btn.disabled).withContext('Guardar Plan habilitado').toBeFalse();
        btn.click();
        fixture.detectChanges();
      };

      it('no envía el plan recién regenerado; el siguiente clic lo guarda', () => {
        const toast = TestBed.inject(ToastService);
        const warning = spyOn(toast, 'warning');
        const el = openInstallments();
        const amount = component.installmentsArray.at(0).controls['amount'];
        amount.setValue(400);
        fire(el, '3', 'input');

        // Clic en «Guardar Plan» sin salir de CUOTAS: pointerdown → blur → change → click.
        pointerDown();
        fire(el, '3', 'change');
        clickSave();

        expect(planRequests().length).toBe(0);
        expect(warning).toHaveBeenCalledTimes(1);
        expect(component.installmentsArray.length).toBe(3);
        expect(component.saving()).toBeFalse();

        // Segundo clic, ya viendo el plan nuevo: se guarda tal cual se muestra.
        pointerDown();
        clickSave();
        const reqs = planRequests();
        expect(reqs.length).toBe(1);
        const body = reqs[0].request.body as any;
        expect(body.payment_installments.length).toBe(3);
        expect(
          Math.round(body.payment_installments.reduce((s: number, i: any) => s + i.amount, 0) * 100),
        ).toBe(100000);
        reqs[0].flush({ data: { id: 1, payment_plan: 'installments' } });
        expect(warning).toHaveBeenCalledTimes(1);
      });

      it('el bloqueo es de un solo uso: un segundo clic sin pointerdown/keydown guarda', () => {
        const toast = TestBed.inject(ToastService);
        const warning = spyOn(toast, 'warning');
        const el = openInstallments();

        // Activación sintética (lector de pantalla / control por voz): ningún
        // pointerdown ni keydown llega al documento entre los dos clics.
        pointerDown();
        fire(el, '3', 'change');
        clickSave();
        expect(planRequests().length).toBe(0);
        expect(warning).toHaveBeenCalledTimes(1);

        clickSave();
        const reqs = planRequests();
        expect(reqs.length).toBe(1);
        expect((reqs[0].request.body as any).payment_installments.length).toBe(3);
        reqs[0].flush({ data: { id: 1, payment_plan: 'installments' } });
        expect(warning).toHaveBeenCalledTimes(1);
      });

      it('regenerar otra vez rearma el bloqueo para ese nuevo plan', () => {
        const toast = TestBed.inject(ToastService);
        const warning = spyOn(toast, 'warning');
        const el = openInstallments();
        pointerDown();
        fire(el, '3', 'change');
        clickSave();
        fire(el, '5', 'change');
        clickSave();
        expect(planRequests().length).toBe(0);
        expect(warning).toHaveBeenCalledTimes(2);
        expect(component.installmentsArray.length).toBe(5);
      });

      it('confirmar con Tab y luego hacer clic guarda sin aviso', () => {
        const toast = TestBed.inject(ToastService);
        const warning = spyOn(toast, 'warning');
        const el = openInstallments();
        el.focus();
        el.value = '4';
        // Tab: keydown (nuevo gesto) → blur → change.
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        el.blur();
        fire(el, '4', 'change');
        expect(component.installmentsArray.length).toBe(4);

        pointerDown();
        clickSave();
        const reqs = planRequests();
        expect(reqs.length).toBe(1);
        expect((reqs[0].request.body as any).payment_installments.length).toBe(4);
        reqs[0].flush({ data: { id: 1, payment_plan: 'installments' } });
        expect(warning).not.toHaveBeenCalled();
      });

      it('confirmar con Enter y luego hacer clic guarda sin aviso', () => {
        const toast = TestBed.inject(ToastService);
        const warning = spyOn(toast, 'warning');
        const el = openInstallments();
        el.focus();
        el.value = '4';
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        fixture.detectChanges();
        expect(component.installmentsArray.length).toBe(4);

        pointerDown();
        clickSave();
        const reqs = planRequests();
        expect(reqs.length).toBe(1);
        expect((reqs[0].request.body as any).payment_installments.length).toBe(4);
        reqs[0].flush({ data: { id: 1, payment_plan: 'installments' } });
        expect(warning).not.toHaveBeenCalled();
      });

      it('confirmar el mismo número en el clic no bloquea el guardado', () => {
        const el = openInstallments();
        pointerDown();
        fire(el, '2', 'change');
        component.submit();
        const reqs = planRequests();
        expect(reqs.length).toBe(1);
        reqs[0].flush({ data: { id: 1, payment_plan: 'installments' } });
      });
    });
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
        {
          provide: WithholdingTaxService,
          useValue: {
            getPurchaseNotice: () =>
              of({ status: 'late', amount: 200, paid_on_document: 0, paid_on_order: 0, purchase_balance: 0, payment_deductions: [{ amount: 50, own: false }, { amount: 200, own: true }], has_adjustments: false, only_withholding_left: false }),
          },
        },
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

  it('QUI-1422: el aviso de retención calcula con la cuota, no con todo el saldo', () => {
    open({ presetScheduleId: 12, presetAmount: 150, presetDate: '2026-10-20' });
    fixture.detectChanges();

    const notice = text('[data-testid="purchase-withholding-notice"]');
    expect(notice).toContain('si registras $150.00, se descuentan $50.00 en total y salen $100.00');
    expect(notice).not.toContain('se descuenta sola');
    expect(component.amountValue()).toBe(150);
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
