import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { PosSessionCloseModalComponent } from './pos-session-close-modal.component';
import { CashSessionPendingOrder, PosCashRegisterService } from '../services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import { SaleTicketAutoPrintService } from '../services/sale-ticket-auto-print.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PaymentMethodsService } from '../../settings/payments/services/payment-methods.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { StoreSettingsService } from '../../settings/general/services/store-settings.service';

/**
 * QUI-920 (devuelto por QA, H1/H2): una orden anulada nunca se puede
 * seleccionar para «Completar» y los textos del aviso respetan el plural.
 */
describe('PosSessionCloseModalComponent — órdenes pendientes (QUI-920)', () => {
  let component: PosSessionCloseModalComponent;
  let afterCharge: jasmine.Spy;

  beforeEach(async () => {
    afterCharge = jasmine.createSpy('afterCharge').and.resolveTo();
    await TestBed.configureTestingModule({
      imports: [PosSessionCloseModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCashRegisterService, useValue: {} },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge } },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: StoreSettingsService, useValue: { getSettings: () => of({}) } },
        { provide: StoreSettingsFacade, useValue: { pos: signal(null) } },
      ],
    })
      .overrideComponent(PosSessionCloseModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();

    component = TestBed.createComponent(PosSessionCloseModalComponent).componentInstance;
  });

  const order = (state: string, version: string | null = '2026-12-03T10:00:00.000Z'): CashSessionPendingOrder => ({
    id: 1,
    order_number: 'POS-2026-0034',
    state,
    remaining_balance: 8000,
    reasons: ['balance'],
    version,
    fingerprint: 'f'.repeat(64),
  });

  const checkboxEvent = () => {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    return { event: { currentTarget: input } as unknown as Event, input };
  };

  it('no permite seleccionar una orden cancelada o reembolsada', () => {
    expect(component.isPendingOrderSelectable(order('cancelled'))).toBeFalse();
    expect(component.isPendingOrderSelectable(order('refunded'))).toBeFalse();
    expect(component.isPendingOrderSelectable(order('finished'))).toBeTrue();
    expect(component.isPendingOrderSelectable(order('processing', null))).toBeFalse();

    const { event, input } = checkboxEvent();
    component.onPendingSelectionChange(event, order('cancelled'));
    expect(input.checked).toBeFalse();
    expect(component.selectedPendingOrders().length).toBe(0);
  });

  it('sigue permitiendo seleccionar una orden finalizada con saldo', () => {
    const { event } = checkboxEvent();
    component.onPendingSelectionChange(event, order('finished'));
    expect(component.selectedPendingOrders().length).toBe(1);
  });

  it('usa singular con 1 y plural con el resto', () => {
    expect(component.pluralOrders(1, 'orden pendiente', 'órdenes pendientes')).toBe('1 orden pendiente');
    expect(component.pluralOrders(3, 'orden pendiente', 'órdenes pendientes')).toBe('3 órdenes pendientes');
    expect(component.pluralOrders(1, 'orden seleccionada', 'órdenes seleccionadas')).toBe('1 orden seleccionada');
    expect(component.pluralOrders(1, 'orden', 'órdenes')).toBe('1 orden');
    expect(component.pluralOrders(0, 'orden', 'órdenes')).toBe('0 órdenes');
  });

  it('al cobrar una orden pendiente pide su ticket; sin cobro no', () => {
    const session = signal({ id: 7 });
    Object.assign(component, { session });
    (TestBed.inject(PosCashRegisterService) as unknown as Record<string, unknown>)['processCashSessionOrder'] = () =>
      of({ state: 'delivered' });
    component.finishWorkflowOrders.set([order('processing')]);
    component.finishWorkflowIndex.set(0);
    component.processCurrentFinishOrder({ flow: {} });
    expect(afterCharge).not.toHaveBeenCalled();
    component.processCurrentFinishOrder({ flow: { payment: {} as never } });
    expect(afterCharge).toHaveBeenCalledOnceWith(order('processing').id, { shippedNow: false });
  });

  it('si cobró y despachó de una vez, el tiquete de despacho no se pierde', () => {
    Object.assign(component, { session: signal({ id: 7 }) });
    Object.assign(TestBed.inject(PosCashRegisterService), {
      processCashSessionOrder: () => of({ state: 'shipped', payment_applied: true, shipped_now: true }),
    });
    component.finishWorkflowOrders.set([order('processing')]);
    component.finishWorkflowIndex.set(0);
    component.processCurrentFinishOrder({ flow: { payment: {} as never } });
    expect(afterCharge).toHaveBeenCalledOnceWith(1, { shippedNow: true });
  });

  it('si otro equipo ya la había cobrado, no pide el ticket', () => {
    Object.assign(component, { session: signal({ id: 7 }) });
    Object.assign(TestBed.inject(PosCashRegisterService), {
      processCashSessionOrder: () => of({ state: 'delivered', payment_applied: false }),
    });
    component.finishWorkflowOrders.set([order('processing')]);
    component.finishWorkflowIndex.set(0);
    component.processCurrentFinishOrder({ flow: { payment: {} as never } });
    expect(afterCharge).not.toHaveBeenCalled();
  });

  it('cobró y falló el envío: pide el ticket; si la orden había cambiado, no cobró nada', () => {
    const process = (error: unknown) => {
      afterCharge.calls.reset();
      Object.assign(component, { session: signal({ id: 7 }) });
      Object.assign(TestBed.inject(PosCashRegisterService), {
        processCashSessionOrder: () => throwError(() => error),
        getPendingOrders: () => new Subject(),
      });
      component.finishWorkflowBusy.set(false);
      component.finishWorkflowOrders.set([order('processing')]);
      component.finishWorkflowIndex.set(0);
      component.processCurrentFinishOrder({ flow: { payment: {} as never } });
      return afterCharge;
    };
    expect(process({ status: 0 })).toHaveBeenCalledOnceWith(1, { uncertain: true, since: jasmine.any(Number), shippedNow: true });
    expect(process({ status: 409, error: { error_code: 'X', details: { payment_applied: true } } })).toHaveBeenCalledOnceWith(1, { uncertain: true, since: jasmine.any(Number), shippedNow: true });
    // Rechazada sin cobrar: ya estaba finalizada por otro equipo.
    expect(process({ status: 400, error: { error_code: 'ORD_FAST_TRACK_INVALID_STATE_001' } })).not.toHaveBeenCalled();
    expect(process({ status: 409, error: { error_code: 'ORD_CASH_SESSION_ORDER_STALE_001' } })).not.toHaveBeenCalled();
  });
});

/**
 * QUI-1171 — «Cierre de caja ciego». Activo: el modal solo pide el efectivo
 * contado, no pide el resumen al servidor, no envía esperado y tras cerrar solo
 * muestra «Caja cerrada» (sin diferencia, reporte ni impresión). Apagado o
 * ausente: el cierre de siempre.
 */
describe('PosSessionCloseModalComponent — Cierre de caja ciego (QUI-1171)', () => {
  const pos = signal<unknown>(null);
  const settingsRefresh = jasmine.createSpy('getSettings');
  const getCashSummary = jasmine.createSpy('getCashSummary');
  const getPendingOrders = jasmine.createSpy('getPendingOrders');
  const closeSession = jasmine.createSpy('closeSession');
  const getCloseReport = jasmine.createSpy('getCloseReport');
  const summary = {
    opening: 0,
    sales_total: 987654,
    sales_count: 1,
    sales_by_method: [{ method: 'cash', count: 1, total: 987654 }],
    cash_sales: 987654,
    cash_in: 0,
    cash_out: 0,
    cash_refunds: 0,
    expected_cash_total: 987654,
    non_cash_total: 0,
  };
  const pending = {
    tracking_enabled: true,
    legacy_unattributed: null,
    count: 0,
    operational_count: 0,
    balance_count: 0,
    balance_total: 0,
    fingerprint: 'f'.repeat(64),
    page: 1,
    limit: 10,
    data: [],
  };

  const render = async (posSettings: unknown, setup?: () => void) => {
    pos.set(posSettings);
    settingsRefresh.calls.reset();
    settingsRefresh.and.returnValue(of({}));
    getCashSummary.calls.reset();
    getCashSummary.and.returnValue(of(summary));
    getPendingOrders.calls.reset();
    getPendingOrders.and.returnValue(of(pending));
    closeSession.calls.reset();
    getCloseReport.calls.reset();
    getCloseReport.and.returnValue(new Subject());
    setup?.();
    await TestBed.configureTestingModule({
      imports: [PosSessionCloseModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$ ${v}` },
        },
        provideRouter([]),
        // Servicios de los modales hijos (completar orden): no se llaman aquí.
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: PosCashRegisterService,
          useValue: { getCashSummary, getPendingOrders, closeSession, getCloseReport },
        },
        { provide: CashSessionReportPrintService, useValue: {} },
        {
          provide: ToastService,
          useValue: {
            warning: () => undefined,
            error: () => undefined,
            info: () => undefined,
            success: () => undefined,
          },
        },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: StoreSettingsService, useValue: { getSettings: settingsRefresh } },
        { provide: StoreSettingsFacade, useValue: { pos } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PosSessionCloseModalComponent);
    fixture.componentRef.setInput('session', {
      id: 7,
      status: 'open',
      opening_amount: 50000,
      opened_by_user: { id: 1, first_name: 'Ana', last_name: 'Torres' },
    });
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    return fixture;
  };

  const text = (el: HTMLElement) => el.textContent ?? '';
  const count = (fixture: { componentInstance: PosSessionCloseModalComponent }, amount: number) =>
    fixture.componentInstance.form
      .get('actual_closing_amount')!
      .setValue(amount, { emitModelToViewChange: false });
  const blind = { cash_register: { enabled: true, blind_close: true } };

  it('activo: solo pide el efectivo contado y no pide ni muestra montos', async () => {
    const fixture = await render(blind);
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector('[data-testid="blind-close-notice"]')).not.toBeNull();
    expect(text(page)).toContain('Conteo Real de Efectivo');
    expect(text(page)).not.toContain('Resumen de Movimientos');
    expect(text(page)).not.toContain('Efectivo Esperado en Caja');
    expect(text(page)).not.toContain('Monto Apertura');
    expect(text(page)).not.toContain('987');
    expect(text(page)).not.toContain('50000');
    expect(getCashSummary).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('activo: confirma sin enviar esperado y después solo muestra «Caja cerrada»', async () => {
    const fixture = await render(blind);
    closeSession.and.returnValue(
      of({ id: 7, status: 'closed', cash_register_id: 1, blind_close: true }),
    );
    count(fixture, 120000);
    fixture.componentInstance.onClose();
    await fixture.whenStable();

    expect(closeSession).toHaveBeenCalledWith(
      7,
      120000,
      jasmine.anything(),
      undefined,
      jasmine.objectContaining({ pending_decision: 'resolved' }),
    );
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector('[data-testid="blind-close-done"]')).not.toBeNull();
    expect(text(page)).toContain('Caja cerrada');
    expect(text(page)).not.toContain('Imprimir');
    expect(text(page)).not.toContain('Sobrante');
    expect(text(page)).not.toContain('Faltante');
    expect(getCloseReport).not.toHaveBeenCalled();
    expect(getCashSummary).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('activo: «Finalizar» avisa el cierre ciego al POS (sin diferencia ni resumen IA)', async () => {
    const fixture = await render(blind);
    closeSession.and.returnValue(of({ id: 7, status: 'closed', blind_close: true }));
    const emitted: unknown[] = [];
    fixture.componentInstance.sessionClosed.subscribe((s) => emitted.push(s));
    count(fixture, 1000);
    fixture.componentInstance.onClose();
    await fixture.whenStable();
    fixture.componentInstance.finish();
    expect(emitted).toEqual([jasmine.objectContaining({ id: 7, blind_close: true })]);
    fixture.destroy();
  });

  it('apagado (o sin el ajuste): el cierre sigue igual que hoy', async () => {
    const fixture = await render({ cash_register: { enabled: true } });
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector('[data-testid="blind-close-notice"]')).toBeNull();
    expect(text(page)).toContain('Resumen de Movimientos');
    expect(text(page)).toContain('Efectivo Esperado en Caja');
    expect(text(page)).toContain('987');

    closeSession.and.returnValue(of({ id: 7, status: 'closed', difference: -1000 }));
    count(fixture, 986654);
    fixture.componentInstance.onClose();
    await fixture.whenStable();
    expect(closeSession).toHaveBeenCalledWith(
      7,
      986654,
      jasmine.anything(),
      987654,
      jasmine.objectContaining({ pending_decision: 'resolved' }),
    );
    expect(getCloseReport).toHaveBeenCalledWith(7);
    expect(text(page)).toContain('Faltante');
    expect(text(page)).toContain('Imprimir');
    fixture.destroy();
  });

  it('QUI-1463: las transferencias salen después del efectivo esperado y dicen que no lo cambian', async () => {
    const transfers = { confirmed: { count: 2, total: 150000 }, missing: { count: 1, total: 30000 }, not_arrived: { count: 1, total: 20000 } };
    const fixture = await render({ cash_register: { enabled: true } }, () =>
      getCashSummary.and.returnValue(of({ ...summary, transfers })),
    );
    const page = fixture.nativeElement as HTMLElement;
    const at = (words: string) => text(page).indexOf(words);
    expect(at('Efectivo Esperado en Caja')).toBeGreaterThan(-1);
    expect(at('Verificadas (2)')).toBeGreaterThan(at('Efectivo Esperado en Caja'));
    expect(at('Por verificar (1)')).toBeGreaterThan(at('Verificadas (2)'));
    expect(at('No llegó (1)')).toBeGreaterThan(at('Por verificar (1)'));
    expect(page.querySelector('[data-testid="transfers-note"]')?.textContent?.trim()).toBe(
      'Solo ventas de este turno. No cambian el efectivo esperado.',
    );
    fixture.destroy();
  });

  it('relee los ajustes al abrir y no pide el resumen mientras tanto', async () => {
    const settings$ = new Subject<unknown>();
    const fixture = await render({ cash_register: { enabled: true } }, () =>
      settingsRefresh.and.returnValue(settings$),
    );
    expect(settingsRefresh).toHaveBeenCalledWith({ forceRefresh: true });
    expect(getCashSummary).not.toHaveBeenCalled();
    count(fixture, 1000);
    expect(fixture.componentInstance.canClose()).toBeFalse();

    // El dueño activó el cierre ciego: al terminar la relectura no se pide el resumen.
    pos.set(blind);
    settings$.next({});
    settings$.complete();
    await fixture.whenStable();
    expect(getCashSummary).not.toHaveBeenCalled();
    expect(getPendingOrders).toHaveBeenCalled();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="blind-close-notice"]'),
    ).not.toBeNull();
    fixture.destroy();
  });

  it('si el servidor niega el resumen por cierre ciego, relee los ajustes y sigue en modo ciego', async () => {
    const fixture = await render({ cash_register: { enabled: true } }, () =>
      getCashSummary.and.callFake(() => {
        // La relectura que dispara el 403 trae el ajuste activo.
        pos.set(blind);
        return throwError(() => ({
          status: 403,
          error: { error_code: 'CASH_SESSION_BLIND_CLOSE_001' },
        }));
      }),
    );
    expect(getCashSummary).toHaveBeenCalledTimes(1);
    expect(settingsRefresh).toHaveBeenCalledTimes(2);
    expect(fixture.componentInstance.pendingError()).toBeFalse();
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector('[data-testid="blind-close-notice"]')).not.toBeNull();
    expect(text(page)).not.toContain('987');
    fixture.destroy();
  });
});
