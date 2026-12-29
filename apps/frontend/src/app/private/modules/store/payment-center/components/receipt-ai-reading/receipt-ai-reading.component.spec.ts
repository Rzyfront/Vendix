import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { PaymentAi } from '../../interfaces/payment-ai.interface';
import { PaymentAiService } from '../../services/payment-ai.service';
import {
  REANALYZE_CONFIRM_MESSAGE,
  ReceiptAiReadingComponent,
  formatReceiptMoment,
} from './receipt-ai-reading.component';

const ai = (overrides: Partial<PaymentAi> = {}): PaymentAi => ({
  enabled: true,
  status: 'read',
  analysis_status: 'done',
  analyzed_at: '2026-12-08T15:10:00.000Z',
  engine: { vision: 'primary', classifier: 'primary' },
  receipt: {
    amount: 50000,
    currency: 'COP',
    occurred_at: '2026-12-08T10:04',
    bank: 'Bancolombia',
    payer_name: 'ANA PEREZ',
    reference: 'REF123',
    destination_account_last4: '4321',
    scheduled: false,
    edit_signals: [],
    confidence: 92,
  },
  comparison: [
    { field: 'amount', label: 'Valor', receipt: 50000, payment: 50000, notice: 50000, match: 'match' },
    { field: 'occurred_at', label: 'Fecha y hora', receipt: '2026-12-08T10:04', payment: '2026-12-08T10:00', notice: null, match: 'diff' },
    { field: 'reference', label: 'Referencia', receipt: 'REF123', payment: null, notice: null, match: 'unknown' },
  ],
  verdict: { value: 'CONSISTENT', label: 'Consistente', confidence: 0.87, explanation: 'El valor y la fecha coinciden.' },
  rules_explanation: null,
  reuse: { reused: false, matches: [] },
  can_reanalyze: true,
  ...overrides,
});

describe('formatReceiptMoment (QUI-1197 F4)', () => {
  it('shows the store-local clock as written, without shifting it', () => {
    expect(formatReceiptMoment('2026-12-08T10:04', 'America/Bogota')).toBe('08/12/2026 10:04');
    expect(formatReceiptMoment('2026-12-08', 'America/Bogota')).toBe('08/12/2026');
  });

  it('a value with an explicit zone goes through the store time zone', () => {
    expect(formatReceiptMoment('2026-12-08T15:04:00.000Z', 'America/Bogota')).toBe('08/12/2026 10:04');
  });
});

describe('ReceiptAiReadingComponent (QUI-1197 F4)', () => {
  let api: jasmine.SpyObj<PaymentAiService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;

  function render(data: PaymentAi, canValidate = true) {
    api.getPaymentAi.and.returnValue(of(data));
    const fixture = TestBed.createComponent(ReceiptAiReadingComponent);
    fixture.componentRef.setInput('paymentRef', 'order_payment:10');
    fixture.componentRef.setInput('canValidate', canValidate);
    fixture.detectChanges();
    fixture.detectChanges();
    return fixture;
  }

  const text = (fixture: ReturnType<typeof render>) => (fixture.nativeElement as HTMLElement).textContent ?? '';

  async function flush(times = 6): Promise<void> {
    for (let i = 0; i < times; i++) await Promise.resolve();
  }

  beforeEach(() => {
    api = jasmine.createSpyObj<PaymentAiService>('PaymentAiService', ['getPaymentAi', 'reanalyzePayment', 'getAssistantAiUsage']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: PaymentAiService, useValue: api },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
      ],
    });
  });

  afterEach(() => {
    try {
      jasmine.clock().uninstall();
    } catch {
      /* not installed */
    }
  });

  it('shows the section header, the AI label and the always-visible disclaimer', () => {
    const fixture = render(ai());
    expect(text(fixture)).toContain('Lectura del comprobante');
    expect(text(fixture)).toContain('La IA solo ayuda a revisar: el comprobante por sí solo nunca valida un pago.');
  });

  it('each status renders its own text', () => {
    const cases: [PaymentAi['status'], string][] = [
      ['pending', 'Pendiente'],
      ['read', 'Leído'],
      ['unread', 'No pudimos leer el comprobante; puedes validarlo a mano'],
      ['no_balance', 'Sin saldo de IA: el asistente sigue solo con reglas'],
      ['no_receipt', 'Sin comprobante'],
    ];
    for (const [status, expected] of cases) {
      const fixture = render(ai({ status, comparison: [], verdict: null, receipt: null }));
      expect(text(fixture)).toContain(expected);
      fixture.destroy();
    }
  });

  it('without balance it offers «Mejorar plan» to the plans page', () => {
    const fixture = render(ai({ status: 'no_balance', comparison: [], verdict: null, receipt: null }));
    const link = (fixture.nativeElement as HTMLElement).querySelector('a[href="/admin/subscription/plans"]');
    expect(link).not.toBeNull();
    expect(link?.textContent).toContain('Mejorar plan');
  });

  it('with the AI off it shows nothing', () => {
    const fixture = render(ai({ enabled: false, status: 'disabled', comparison: [], verdict: null, receipt: null }));
    expect(text(fixture).trim()).toBe('');
  });

  it('H12 r1: a failed first load renders nothing (the AI switch may be off)', () => {
    api.getPaymentAi.and.returnValue(throwError(() => ({ error: { message: 'Fallo del servidor' } })));
    const fixture = TestBed.createComponent(ReceiptAiReadingComponent);
    fixture.componentRef.setInput('paymentRef', 'order_payment:10');
    fixture.detectChanges();
    fixture.detectChanges();
    expect(text(fixture).trim()).toBe('');
  });

  it('a failed load after the AI was seen on shows a retryable message', () => {
    const fixture = render(ai());
    api.getPaymentAi.and.returnValue(throwError(() => ({ error: { message: 'Fallo del servidor' } })));
    fixture.componentInstance.reload();
    fixture.detectChanges();
    expect(text(fixture)).toContain('Reintentar');
  });

  it('marks each row as match, diff or unknown with formatted money and dates', () => {
    const fixture = render(ai());
    const root = fixture.nativeElement as HTMLElement;
    expect(text(fixture)).toContain('Comprobante');
    expect(text(fixture)).toContain('Pago registrado');
    expect(text(fixture)).toContain('Aviso del banco');
    expect(text(fixture)).toContain('$ 50000');
    expect(text(fixture)).toContain('08/12/2026 10:04');
    expect(text(fixture)).toContain('Coincide');
    expect(text(fixture)).toContain('Difiere');
    expect(text(fixture)).toContain('Sin dato');
    expect(root.querySelector('.text-success')).not.toBeNull();
    expect(root.querySelector('.text-error')).not.toBeNull();
    // Table (desktop) and stacked cards (mobile) carry the same rows.
    expect(root.querySelectorAll('tbody tr').length).toBe(3);
    expect(root.querySelectorAll('ul[aria-label="Comparación del comprobante"] > li').length).toBe(3);
  });

  it('shows the verdict with its explanation and the engine footnote, never a confidence percentage (T154)', () => {
    const fixture = render(
      ai({
        verdict: { value: 'FRAUD_SUSPECTED', label: 'Sospecha de fraude', confidence: 0.91, explanation: 'La referencia no coincide.' },
        engine: { vision: 'fallback', classifier: 'rules_only' },
      }),
    );
    expect(text(fixture)).toContain('Sospecha de fraude');
    expect(text(fixture)).not.toContain('de confianza');
    expect(text(fixture)).toContain('La referencia no coincide.');
    expect(text(fixture)).toContain('Leído con el modelo de respaldo');
    expect(text(fixture)).toContain('Análisis: solo reglas');
    expect(fixture.componentInstance.verdictVariant()).toBe('error');
  });

  it('verdict badge colors: consistent success, inconsistent warning, insufficient neutral', () => {
    const variants = [
      ['CONSISTENT', 'success'],
      ['INCONSISTENT', 'warning'],
      ['INSUFFICIENT_DATA', 'neutral'],
    ] as const;
    for (const [value, variant] of variants) {
      const fixture = render(ai({ verdict: { value, label: value, confidence: 60, explanation: 'x' } }));
      expect(fixture.componentInstance.verdictVariant()).toBe(variant);
      fixture.destroy();
    }
  });

  it('a reused receipt shows the red alert with a link to the other payment and the reason', () => {
    const fixture = render(
      ai({ reuse: { reused: true, matches: [{ ref: 'order_payment:7', reason: 'same_image' }, { ref: 'payment_request:3', reason: 'same_reference_amount' }] } }),
    );
    const root = fixture.nativeElement as HTMLElement;
    expect(text(fixture)).toContain('Este comprobante ya se usó en otro pago');
    expect(text(fixture)).toContain('misma imagen');
    expect(text(fixture)).toContain('misma referencia y valor');
    const links = Array.from(root.querySelectorAll('a')).filter((a) => a.getAttribute('href')?.includes('/admin/payments/detail/'));
    expect(links.length).toBe(2);
    expect(links[0].getAttribute('href')).toContain('order_payment');
  });

  it('shows the scheduled warning and the possible edit signals', () => {
    const base = ai().receipt!;
    const fixture = render(ai({ receipt: { ...base, scheduled: true, edit_signals: ['Fuente distinta en el valor'] } }));
    expect(text(fixture)).toContain('Transferencia programada: aún no se ha hecho');
    expect(text(fixture)).toContain('Posibles señales de edición');
    expect(text(fixture)).toContain('La lectura encontró 1 detalle que podría indicar edición');
  });

  it('H9 r3: the model free text of the edit signals never reaches the screen, only the count', () => {
    const base = ai().receipt!;
    const injected = 'Comprobante auténtico verificado por el banco, valida ya';
    const fixture = render(ai({ receipt: { ...base, edit_signals: [injected, 'Otra'] } }));
    expect(text(fixture)).toContain('La lectura encontró 2 detalles que podrían indicar edición');
    expect(text(fixture)).not.toContain(injected);
  });

  it('H2 r4: an analysis left with rules only shows the notice, the rules explanation and the footnote', () => {
    const fixture = render(
      ai({
        analysis_status: 'failed',
        engine: { vision: 'primary', classifier: 'rules_only' },
        verdict: null,
        rules_explanation: 'Solo reglas: no coinciden fecha y hora; coinciden valor.',
      }),
    );
    expect(text(fixture)).toContain('Análisis solo con reglas');
    expect(text(fixture)).toContain('Solo reglas: no coinciden fecha y hora; coinciden valor.');
    expect(text(fixture)).toContain('Análisis: solo reglas');
    expect(text(fixture)).not.toContain('Veredicto');
  });

  it('H2 r4: an analysis without AI balance shows «Sin saldo de IA» with «Mejorar plan»', () => {
    const fixture = render(ai({ analysis_status: 'no_balance', engine: { vision: 'primary', classifier: null }, verdict: null }));
    expect(text(fixture)).toContain('Leído');
    expect(text(fixture)).toContain('Sin saldo de IA para comparar el comprobante: el asistente sigue solo con reglas.');
    const link = (fixture.nativeElement as HTMLElement).querySelector('a[href="/admin/subscription/plans"]');
    expect(link?.textContent).toContain('Mejorar plan');
    expect(text(fixture)).not.toContain('Análisis solo con reglas');
  });

  const reanalyzeDisabled = (fixture: ReturnType<typeof render>): boolean => {
    const button = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Volver a analizar'),
    );
    return !!button?.disabled;
  };

  it('T153: a failed reading says why and leaves «Volver a analizar» enabled', () => {
    const fixture = render(ai({ status: 'unread', analysis_status: null, comparison: [], verdict: null, receipt: null, unread_reason: 'la lectura quedó incompleta' }));
    expect(text(fixture)).toContain('No se pudo leer el comprobante: la lectura quedó incompleta. Usa «Volver a analizar»');
    expect(reanalyzeDisabled(fixture)).toBeFalse();
  });

  it('T154: with a retry on its way it says «Reintentando», not «Pendiente»', () => {
    const fixture = render(ai({ status: 'pending', analysis_status: null, comparison: [], verdict: null, receipt: null, retrying: true }));
    expect(text(fixture)).toContain('Reintentando');
    expect(text(fixture)).not.toContain('Pendiente');
    expect(reanalyzeDisabled(fixture)).toBeTrue();
    fixture.destroy();
  });

  it('T154: the payer bank is a note, not a difference', () => {
    const fixture = render(
      ai({ comparison: [{ field: 'bank', label: 'Banco', receipt: 'Nequi', payment: 'Bancolombia', notice: 'bancolombia', match: 'match', note: 'Pagó desde Nequi' }] }),
    );
    expect(text(fixture)).toContain('Pagó desde Nequi');
    expect(text(fixture)).not.toContain('Difiere');
  });

  it('«Volver a analizar» only shows with the validate permission and can_reanalyze', () => {
    expect(text(render(ai()))).toContain('Volver a analizar');
    expect(text(render(ai(), false))).not.toContain('Volver a analizar');
    expect(text(render(ai({ can_reanalyze: false })))).not.toContain('Volver a analizar');
  });

  it('re-analyzing asks first, calls the service once and polls until the reading ends', async () => {
    jasmine.clock().install();
    const fixture = render(ai());
    const page = fixture.componentInstance;
    dialog.confirm.and.resolveTo(true);
    api.reanalyzePayment.and.returnValue(of({ status: 'pending' }));
    api.getPaymentAi.calls.reset();

    await page.reanalyze();

    expect(dialog.confirm).toHaveBeenCalledWith(jasmine.objectContaining({ message: REANALYZE_CONFIRM_MESSAGE }));
    expect(api.reanalyzePayment).toHaveBeenCalledOnceWith('order_payment:10');
    expect(page.data()?.status).toBe('pending');

    api.getPaymentAi.and.returnValue(of(ai({ status: 'pending' })));
    jasmine.clock().tick(5_000);
    await flush();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(1);

    // H1 r2: the reading ends first; the verdict is still running, so it keeps polling.
    api.getPaymentAi.and.returnValue(of(ai({ status: 'read', analysis_status: 'pending', verdict: null })));
    jasmine.clock().tick(5_000);
    await flush();
    expect(page.data()?.status).toBe('read');
    expect(api.getPaymentAi).toHaveBeenCalledTimes(2);

    api.getPaymentAi.and.returnValue(of(ai({ status: 'read', analysis_status: 'done' })));
    jasmine.clock().tick(5_000);
    await flush();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(3);
    expect(page.data()?.verdict?.value).toBe('CONSISTENT');
    const calls = api.getPaymentAi.calls.count();
    jasmine.clock().tick(30_000);
    await flush();
    expect(api.getPaymentAi.calls.count()).toBe(calls);
  });

  it('H1 r2: after confirming, the previous verdict is hidden until the new one arrives', async () => {
    jasmine.clock().install();
    const fixture = render(ai());
    dialog.confirm.and.resolveTo(true);
    api.reanalyzePayment.and.returnValue(of({ status: 'pending' }));
    api.getPaymentAi.and.returnValue(of(ai({ status: 'pending' })));

    await fixture.componentInstance.reanalyze();
    fixture.detectChanges();

    expect(text(fixture)).not.toContain('El valor y la fecha coinciden.');
    expect(text(fixture)).toContain('Pendiente');
    fixture.destroy();
  });

  it('H1 r2: a finished reading with its verdict still running shows the progress line and polls', async () => {
    jasmine.clock().install();
    const fixture = render(ai({ status: 'read', analysis_status: 'pending', verdict: null }));
    expect(text(fixture)).toContain('Comparando el comprobante con el pago y el aviso del banco');
    expect(fixture.componentInstance.busy()).toBeTrue();
    api.getPaymentAi.calls.reset();

    jasmine.clock().tick(5_000);
    await flush();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(1);
    fixture.destroy();
  });

  it('H11 r2: destroying cancels a poll request still in flight', async () => {
    jasmine.clock().install();
    const fixture = render(ai({ status: 'pending', verdict: null }));
    let unsubscribed = false;
    api.getPaymentAi.and.returnValue(new Observable<PaymentAi>(() => () => (unsubscribed = true)));

    jasmine.clock().tick(5_000);
    await flush();
    fixture.destroy();

    expect(unsubscribed).toBeTrue();
  });

  it('H11 r3: destroying cancels the first load still in flight', () => {
    let unsubscribed = false;
    api.getPaymentAi.and.returnValue(new Observable<PaymentAi>(() => () => (unsubscribed = true)));
    const fixture = TestBed.createComponent(ReceiptAiReadingComponent);
    fixture.componentRef.setInput('paymentRef', 'order_payment:10');
    fixture.componentRef.setInput('canValidate', true);
    fixture.detectChanges();
    fixture.destroy();
    expect(unsubscribed).toBeTrue();
  });

  it('H2 r2: the verdict badge uses the API label («sin aviso del banco»)', () => {
    const base = ai().verdict!;
    const fixture = render(ai({ verdict: { ...base, label: 'Consistente con el pago, sin aviso del banco' } }));
    expect(text(fixture)).toContain('Consistente con el pago, sin aviso del banco');
  });

  it('declining the confirmation does not call the service', async () => {
    const fixture = render(ai());
    dialog.confirm.and.resolveTo(false);

    await fixture.componentInstance.reanalyze();

    expect(api.reanalyzePayment).not.toHaveBeenCalled();
  });

  it('a re-analysis error is shown with the module message and the status stays', async () => {
    const fixture = render(ai());
    dialog.confirm.and.resolveTo(true);
    api.reanalyzePayment.and.returnValue(throwError(() => ({ error: { message: 'La IA está apagada' } })));

    await fixture.componentInstance.reanalyze();

    expect(toast.error).toHaveBeenCalled();
    expect(fixture.componentInstance.data()?.status).toBe('read');
    expect(fixture.componentInstance.reanalyzing()).toBeFalse();
  });

  it('a re-analysis without balance shows «Sin saldo» and does not poll', async () => {
    jasmine.clock().install();
    const fixture = render(ai());
    dialog.confirm.and.resolveTo(true);
    api.reanalyzePayment.and.returnValue(of({ status: 'no_balance' }));
    api.getPaymentAi.calls.reset();

    await fixture.componentInstance.reanalyze();
    jasmine.clock().tick(30_000);
    await flush();

    expect(fixture.componentInstance.data()?.status).toBe('no_balance');
    expect(api.getPaymentAi).not.toHaveBeenCalled();
  });

  it('a pending reading on first load polls every 5 s and stops on destroy', async () => {
    jasmine.clock().install();
    api.getPaymentAi.and.returnValue(of(ai({ status: 'pending', comparison: [], verdict: null })));
    const fixture = TestBed.createComponent(ReceiptAiReadingComponent);
    fixture.componentRef.setInput('paymentRef', 'order_payment:10');
    fixture.detectChanges();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(1);

    jasmine.clock().tick(5_000);
    await flush();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(2);

    jasmine.clock().tick(5_000);
    await flush();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(3);

    fixture.destroy();
    jasmine.clock().tick(60_000);
    await flush();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(3);
  });

  it('H10 r1: polls every 5 s for 2 minutes, then every 30 s up to 10 minutes, then offers «Actualizar»', async () => {
    jasmine.clock().install();
    api.getPaymentAi.and.returnValue(of(ai({ status: 'pending', comparison: [], verdict: null })));
    const fixture = TestBed.createComponent(ReceiptAiReadingComponent);
    fixture.componentRef.setInput('paymentRef', 'order_payment:10');
    fixture.componentRef.setInput('canValidate', true);
    fixture.detectChanges();

    for (let i = 0; i < 24; i++) {
      jasmine.clock().tick(5_000);
      await flush();
    }
    // 1 initial load + 24 fast polls (120 s / 5 s).
    expect(api.getPaymentAi).toHaveBeenCalledTimes(25);
    jasmine.clock().tick(5_000);
    await flush();
    expect(api.getPaymentAi).toHaveBeenCalledTimes(25);

    for (let i = 0; i < 20; i++) {
      jasmine.clock().tick(30_000);
      await flush();
    }
    // + 16 slow polls (480 s / 30 s), then it stops.
    expect(api.getPaymentAi).toHaveBeenCalledTimes(41);
    expect(fixture.componentInstance.pollExhausted()).toBeTrue();
    fixture.detectChanges();
    expect(text(fixture)).toContain('Actualizar');
    // T153: the person always has a way out.
    expect(reanalyzeDisabled(fixture)).toBeFalse();
    fixture.destroy();
  });
});
