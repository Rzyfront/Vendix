import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of, Subject } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { PaymentCenterDetail } from '../../interfaces/payment-center.interface';
import { PaymentActionsService } from '../../services/payment-actions.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { isRevertible, PaymentDetailPageComponent } from './payment-detail-page.component';

const detail = (overrides: Partial<PaymentCenterDetail> = {}): PaymentCenterDetail => ({
  ref: 'order_payment:10',
  source_type: 'order_payment',
  source_id: 10,
  origin: { type: 'order', id: 7, number: 'ORD-0007', order_id: 7, payment_request_id: null, layaway_plan_id: null, reservation_id: null },
  customer: { id: 1, name: 'Ana Pérez' },
  method: { type: 'bank_transfer', name: 'Transferencia' },
  bank_account: { id: 3, name: 'Principal', last4: '4321' },
  amount: 50000,
  currency: 'COP',
  state: 'pending',
  validation_state: 'pending',
  has_receipt: true,
  channel: 'ecommerce',
  created_at: '2026-12-08T15:00:00.000Z',
  paid_at: null,
  reference: 'REF-1',
  order_state: 'pending_payment',
  description: null,
  receipt: { available: true, url: 'https://bucket.s3.amazonaws.com/r/receipt.png?sig=1', expires_in_seconds: 300, uploaded_at: '2026-12-08T15:01:00.000Z' },
  validation: { state: 'pending', source: null, validated_by: null, validated_at: null, rejected_by: null, rejected_at: null, reason: null, score: null, explanation: null },
  matched_notice: null,
  history: [{ at: '2026-12-08T15:00:00.000Z', action: 'payment_registered', actor: { id: 1, name: 'Cajero' }, reason: null }],
  ...overrides,
});

describe('PaymentDetailPageComponent (QUI-1197)', () => {
  let api: jasmine.SpyObj<PaymentCenterService>;
  let roles: string[];
  let permissions: string[];
  let owner: boolean;
  const params = new BehaviorSubject(convertToParamMap({ ref: 'order_payment:10' }));

  function setup(d: PaymentCenterDetail) {
    api = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', ['detail', 'paymentCandidates', 'notice']);
    api.detail.and.returnValue(of(d));
    api.paymentCandidates.and.returnValue(
      of({ assistant_enabled: true, candidates: [{ notice_id: 4, payment_ref: d.ref, score: 85, band: 'verified', explanation: 'Valor exacto, 2 minutos de diferencia', ambiguous: false, trusted: true }] }),
    );
    api.notice.and.returnValue(of({ id: 4, status: 'unassigned', received_at: null, bank: 'bancolombia', amount: 50000, occurred_at: '2026-12-08T15:02:00.000Z', payer_name: 'ANA PEREZ' }));
    TestBed.configureTestingModule({
      imports: [PaymentDetailPageComponent],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } },
        { provide: PaymentCenterService, useValue: api },
        { provide: PaymentActionsService, useValue: jasmine.createSpyObj('PaymentActionsService', ['validate', 'reject', 'revert']) },
        { provide: AuthFacade, useValue: { isOwner: () => owner, hasPermission: (p: string) => permissions.includes(p), userRoles: () => roles } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
      ],
    }).overrideComponent(PaymentDetailPageComponent, { set: { imports: [IconComponent], schemas: [NO_ERRORS_SCHEMA] } });
    const fixture = TestBed.createComponent(PaymentDetailPageComponent);
    fixture.detectChanges();
    return fixture;
  }

  beforeEach(() => {
    roles = ['manager'];
    permissions = ['store:payments:view', 'store:payments:validate'];
    owner = false;
  });

  const visible = (fixture: ReturnType<typeof setup>) =>
    fixture.componentInstance.headerActions().filter((a) => a.visible).map((a) => a.id);

  it('QUI-1197 F4: candidates show the AI signals and the «Leído con IA: solo sugerencia» label', () => {
    const fixture = setup(detail());
    api.paymentCandidates.and.returnValue(
      of({
        assistant_enabled: true,
        candidates: [
          {
            notice_id: 4,
            payment_ref: 'order_payment:10',
            score: 70,
            band: 'review',
            explanation: 'Valor exacto',
            ambiguous: false,
            trusted: true,
            ai_signals: ['comprobante coherente +10', 'señales de fraude -30'],
            ai_read_notice: true,
          },
        ],
      }),
    );
    fixture.componentInstance.load();
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('comprobante coherente +10');
    expect(text).toContain('señales de fraude -30');
    expect(text).toContain('Leído con IA: solo sugerencia');
  });

  it('QUI-1197 F4: a plain candidate shows no AI label', () => {
    const fixture = setup(detail());
    expect(fixture.nativeElement.textContent as string).not.toContain('Leído con IA');
  });

  it('pending order transfer: shows data, origin link and the scored candidate; validate and reject available', () => {
    const fixture = setup(detail());
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Ana Pérez');
    expect(text).toContain('Ir a la orden');
    expect(text).toContain('Valor exacto, 2 minutos de diferencia');
    expect(text).toContain('85/100');
    expect(text).toContain('Verificar con este aviso');
    expect(visible(fixture)).toEqual(['reject', 'validate']);
  });

  it('without validate permission there are no actions', () => {
    permissions = ['store:payments:view'];
    const fixture = setup(detail());
    expect(visible(fixture)).toEqual([]);
    expect((fixture.nativeElement.textContent as string)).not.toContain('Verificar con este aviso');
  });

  it('a validated order payment can be reverted only by an admin', () => {
    const validated = detail({
      state: 'succeeded',
      validation_state: 'validated',
      validation: { state: 'validated', source: 'manual', validated_by: { id: 2, name: 'Admin' }, validated_at: '2026-12-08T16:00:00.000Z', rejected_by: null, rejected_at: null, reason: null, score: 85, explanation: 'Valor exacto' },
    });
    expect(visible(setup(validated))).toEqual([]);
    TestBed.resetTestingModule();
    roles = ['admin'];
    expect(visible(setup(validated))).toEqual(['revert']);
  });

  it('QUI-1449: says the assistant validated it, with score and reason in the history, and an admin can revert it', () => {
    roles = ['admin'];
    const fixture = setup(
      detail({
        state: 'succeeded',
        order_state: 'processing',
        validation_state: 'validated',
        validation_source: 'assistant',
        validation: { state: 'validated', source: 'assistant', validated_by: null, validated_at: '2026-12-08T16:00:00.000Z', rejected_by: null, rejected_at: null, reason: null, score: 100, explanation: 'Valor exacto' },
        history: [{ at: '2026-12-08T16:00:00.000Z', action: 'auto_validated', actor: null, reason: 'Puntaje 100. Valor exacto' }],
      }),
    );
    expect(fixture.componentInstance.validationLabel()).toBe('Verificado por el asistente');
    expect(visible(fixture)).toEqual(['revert']);
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Puntaje 100. Valor exacto');
    expect(text).toContain('El asistente ·');
  });

  it('QUI-1449: a pending payment says why it was not validated alone', () => {
    const fixture = setup(
      detail({ auto_validation: { status: 'blocked', reasons: [{ code: 'above_cap', text: 'El valor supera el tope de tu tienda.' }] } }),
    );
    fixture.detectChanges();
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Por qué no se verificó solo');
    expect(text).toContain('El valor supera el tope de tu tienda.');
  });

  it('an advance (payment request) is never revertible from Pagos', () => {
    roles = ['admin'];
    const fixture = setup(
      detail({
        ref: 'payment_request:3',
        source_type: 'payment_request',
        state: 'succeeded',
        validation_state: 'validated',
        validation: { state: 'validated', source: 'manual', validated_by: null, validated_at: '2026-12-08T16:00:00.000Z', rejected_by: null, rejected_at: null, reason: null, score: null, explanation: null },
      }),
    );
    expect(visible(fixture)).toEqual([]);
  });

  it('history shows readable actions with actor and reason', () => {
    const fixture = setup(
      detail({
        history: [
          { at: '2026-12-08T15:00:00.000Z', action: 'payment_registered', actor: { id: 1, name: 'Cajero' }, reason: null },
          { at: '2026-12-08T16:00:00.000Z', action: 'rejected', actor: { id: 2, name: 'Admin' }, reason: 'Valor distinto' },
        ],
      }),
    );
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Pago registrado');
    expect(text).toContain('Pago rechazado');
    expect(text).toContain('Motivo: Valor distinto');
  });

  it('revert stays available on a voided payment (to finish a revert) but not on a finished order', () => {
    roles = ['admin'];
    const validation = { state: 'validated' as const, source: 'manual', validated_by: null, validated_at: '2026-12-08T16:00:00.000Z', rejected_by: null, rejected_at: null, reason: null, score: null, explanation: null };
    expect(visible(setup(detail({ state: 'cancelled', validation_state: 'validated', validation })))).toEqual(['revert']);
    TestBed.resetTestingModule();
    expect(visible(setup(detail({ state: 'succeeded', order_state: 'finished', validation_state: 'validated', validation })))).toEqual([]);
    TestBed.resetTestingModule();
    expect(visible(setup(detail({ state: 'captured', validation_state: 'validated', validation })))).toEqual([]);
    // Already voided: the revert only releases the notice, so a finished order still allows it.
    TestBed.resetTestingModule();
    expect(visible(setup(detail({ state: 'cancelled', order_state: 'finished', validation_state: 'validated', validation })))).toEqual(['revert']);
  });

  it('a paid payment is revertible only while its order still lets the payment be voided', () => {
    expect(['pending_payment', 'processing', 'shipped', 'delivered'].every((s) => isRevertible('succeeded', s))).toBeTrue();
    expect(['created', 'draft', 'cancelled', 'refunded', 'finished', null].some((s) => isRevertible('succeeded', s))).toBeFalse();
    expect(isRevertible('cancelled', 'refunded')).toBeTrue();
    expect(isRevertible('pending', 'processing')).toBeFalse();
  });

  it('candidates still in flight are dropped when the payment reloads (e.g. after validating)', () => {
    const fixture = setup(detail());
    const late = new Subject<any>();
    api.paymentCandidates.and.returnValue(late.asObservable());
    fixture.componentInstance.load();
    api.detail.and.returnValue(of(detail({ validation_state: 'validated', state: 'succeeded' })));
    fixture.componentInstance.load();
    late.next({ assistant_enabled: true, candidates: [{ notice_id: 4, payment_ref: 'order_payment:10', score: 85, band: 'verified', explanation: 'x', ambiguous: false, trusted: true }] });
    expect(fixture.componentInstance.candidates()).toEqual([]);
    expect(fixture.componentInstance.candidatesLoading()).toBeFalse();
  });

  it('an untrusted candidate shows its label and a partially read notice shows «Sin leer / revisar»', () => {
    const fixture = setup(detail());
    api.paymentCandidates.and.returnValue(
      of({ assistant_enabled: true, candidates: [{ notice_id: 4, payment_ref: 'order_payment:10', score: 60, band: 'review', explanation: 'Valor exacto', ambiguous: false, trusted: false, trust_label: 'No confiable: verifica en tu banco antes de validar' }] }),
    );
    api.notice.and.returnValue(of({ id: 4, status: 'untrusted', received_at: null, bank: 'bancolombia', amount: 50000, occurred_at: '2026-12-08T15:02:00.000Z', review: { needed: true, label: 'Sin leer / revisar', reason: 'No se pudo leer la cuenta de destino con seguridad' } }));
    fixture.componentInstance.load();
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('No confiable: verifica en tu banco antes de validar');
    expect(text).toContain('Sin leer / revisar: No se pudo leer la cuenta de destino con seguridad');
  });

  it('T153: the score is explained item by item and an untrusted notice says why', () => {
    const fixture = setup(detail());
    api.paymentCandidates.and.returnValue(
      of({
        assistant_enabled: true,
        candidates: [
          {
            notice_id: 4, payment_ref: 'order_payment:10', score: 100, band: 'review', explanation: 'Texto viejo', ambiguous: false, trusted: false,
            ai_signals: ['comprobante coherente'],
            breakdown: {
              conclusion: 'Coincide el valor, la hora y la cuenta. Falta comprobar el nombre.',
              verified_from: 80,
              items: [
                { key: 'amount', state: 'ok', text: 'El valor es exacto', points: 40, max: 40, optional: false },
                { key: 'reference', state: 'neutral', text: 'Referencia: No viene en el aviso', points: 0, max: 10, optional: true },
              ],
            },
          },
        ],
      }),
    );
    api.notice.and.returnValue(
      of({ id: 4, status: 'untrusted', received_at: null, trust: { signature_method: 'none', signature_verified: false, forwarder_authorized: true, reason: 'unsigned' } }),
    );
    fixture.componentInstance.load();
    fixture.detectChanges();
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Coincide el valor, la hora y la cuenta. Falta comprobar el nombre.');
    expect(text).toContain('40 de 40');
    expect(text).toContain('Referencia: No viene en el aviso');
    expect(text).toContain('opcional, hasta +10');
    expect(text).toContain('con el valor exacto, un aviso auténtico de tu cuenta y un solo pago que coincida');
    expect(text).not.toContain('se restan después');
    expect(text).toContain('No pudimos comprobar que el correo lo haya firmado el banco.');
    expect(text).not.toContain('Texto viejo');
    expect(text).not.toContain('comprobante coherente');
  });

  it('fraud signals are subtracted after the 100 cap and the note says so', () => {
    const fixture = setup(detail());
    api.paymentCandidates.and.returnValue(
      of({
        assistant_enabled: true,
        candidates: [
          {
            notice_id: 4, payment_ref: 'order_payment:10', score: 70, band: 'review', explanation: 'x', ambiguous: false, trusted: true,
            breakdown: {
              conclusion: 'El comprobante tiene señales de fraude.',
              verified_from: 80,
              items: [{ key: 'fraud', state: 'against', text: 'El comprobante tiene señales de fraude', points: -30, max: 0, optional: false }],
            },
          },
        ],
      }),
    );
    fixture.componentInstance.load();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent as string).toContain('sin pasar de 100; las señales de fraude se restan después.');
  });

  it('a newer load drops the previous detail request still in flight', () => {
    const fixture = setup(detail());
    const late = new Subject<PaymentCenterDetail>();
    api.detail.and.returnValue(late.asObservable());
    fixture.componentInstance.load();
    api.detail.and.returnValue(of(detail({ amount: 70000 })));
    fixture.componentInstance.load();
    late.next(detail({ amount: 1 }));
    expect(fixture.componentInstance.detail()?.amount).toBe(70000);
  });

  describe('QUI-1488: una transferencia ya cobrada', () => {
    const verified = { state: 'validated' as const, source: 'manual', validated_by: null, validated_at: '2026-12-08T16:00:00.000Z', rejected_by: null, rejected_at: null, reason: null, score: null, explanation: null };
    const labelOf = (fixture: ReturnType<typeof setup>, id: string) =>
      fixture.componentInstance.headerActions().find((action) => action.id === id)?.label;

    it('por verificar: se verifica o se marca «No llegó», venga de donde venga', () => {
      const fixture = setup(detail({ ref: 'ar_payment:5', source_type: 'ar_payment', source_id: 5, state: 'succeeded', collected: true }));
      expect(fixture.componentInstance.validationLabel()).toBe('Por verificar');
      expect(visible(fixture)).toEqual(['reject', 'validate']);
      expect(labelOf(fixture, 'reject')).toBe('No llegó');
    });

    it('«No llegó» explica qué hacer y todavía se puede verificar', () => {
      const fixture = setup(detail({ state: 'succeeded', collected: true, validation_state: 'rejected' }));
      expect(fixture.componentInstance.validationLabel()).toBe('No llegó');
      expect(fixture.nativeElement.querySelector('[data-testid="not-arrived"]').textContent).toContain('anula el pago o haz la devolución');
      expect(visible(fixture)).toEqual(['validate']);
    });

    it('sin avisos del banco: «Sin verificar» y ofrece conectarlo', () => {
      const fixture = setup(detail({ state: 'succeeded', collected: true, bank_connected: false }));
      api.paymentCandidates.and.returnValue(of({ assistant_enabled: false, candidates: [] }));
      fixture.componentInstance.load();
      fixture.detectChanges();
      expect(fixture.componentInstance.validationLabel()).toBe('Sin verificar');
      expect(fixture.nativeElement.querySelector('[data-testid="connect-bank"]')).not.toBeNull();
    });

    it('revertir no anula el pago, así que no depende del estado de la orden', () => {
      roles = ['admin'];
      const paid = { state: 'succeeded', order_state: 'finished', validation_state: 'validated' as const, collected: true, validation: verified };
      expect(visible(setup(detail({ ...paid, revert_voids_payment: false })))).toEqual(['revert']);
      TestBed.resetTestingModule();
      expect(visible(setup(detail({ ...paid, revert_voids_payment: true })))).toEqual([]);
    });
  });

  it('order state is shown in Spanish', () => {
    const fixture = setup(detail({ order_state: 'created' }));
    expect(fixture.nativeElement.textContent as string).toContain('Creada');
  });

  describe('QUI-1197: subir el comprobante desde Pagos', () => {
    const uploader = (fixture: ReturnType<typeof setup>) =>
      (fixture.nativeElement as HTMLElement).querySelector('app-payment-receipt-upload');

    it('pago de orden con permiso de validar: muestra subir/reemplazar', () => {
      const fixture = setup(detail());
      expect(uploader(fixture)).not.toBeNull();
      expect(fixture.componentInstance.canUploadReceipt()).toBeTrue();
    });

    it('sin permiso de validar: no se puede subir', () => {
      permissions = ['store:payments:view'];
      const fixture = setup(detail());
      expect(uploader(fixture)).toBeNull();
    });

    it('cobro por enlace: no se sube desde la tienda y lo explica', () => {
      const fixture = setup(
        detail({
          ref: 'payment_request:4',
          source_type: 'payment_request',
          source_id: 4,
          receipt: { available: false, url: null, expires_in_seconds: null, uploaded_at: null },
        }),
      );
      expect(uploader(fixture)).toBeNull();
      expect(fixture.nativeElement.textContent).toContain('El cliente sube el comprobante de este cobro desde su enlace de pago.');
    });

    it('pago anulado: no recibe comprobante', () => {
      const fixture = setup(detail({ state: 'cancelled' }));
      expect(uploader(fixture)).toBeNull();
    });
  });
});
