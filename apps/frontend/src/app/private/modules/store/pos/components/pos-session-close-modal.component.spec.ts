import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { Subject, of } from 'rxjs';
import { PosSessionCloseModalComponent } from './pos-session-close-modal.component';
import { CashSessionPendingOrder, PosCashRegisterService } from '../services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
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

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PosSessionCloseModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCashRegisterService, useValue: {} },
        { provide: CashSessionReportPrintService, useValue: {} },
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
});

/**
 * QUI-1171: «Mostrar efectivo esperado al cerrar». Apagado = arqueo ciego; la
 * clave ausente conserva el comportamiento de siempre (se muestra).
 */
describe('PosSessionCloseModalComponent — visibilidad del efectivo esperado (QUI-1171)', () => {
  const pos = signal<unknown>(null);

  const create = async (posSettings: unknown) => {
    pos.set(posSettings);
    await TestBed.configureTestingModule({
      imports: [PosSessionCloseModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCashRegisterService, useValue: {} },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: ToastService, useValue: { warning: () => undefined, error: () => undefined } },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: StoreSettingsService, useValue: { getSettings: () => of({}) } },
        { provide: StoreSettingsFacade, useValue: { pos } },
      ],
    })
      .overrideComponent(PosSessionCloseModalComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
    return TestBed.createComponent(PosSessionCloseModalComponent).componentInstance;
  };

  it('muestra el esperado cuando la tienda no tiene el ajuste (comportamiento actual)', async () => {
    const component = await create({ cash_register: { enabled: true } });
    expect(component.showExpectedCash()).toBeTrue();
  });

  it('muestra el esperado sin ajustes de POS cargados', async () => {
    const component = await create(null);
    expect(component.showExpectedCash()).toBeTrue();
  });

  it('muestra el esperado con el toggle encendido', async () => {
    const component = await create({ cash_register: { show_expected_cash_on_close: true } });
    expect(component.showExpectedCash()).toBeTrue();
  });

  it('oculta el esperado con el toggle apagado (arqueo ciego)', async () => {
    const component = await create({ cash_register: { show_expected_cash_on_close: false } });
    expect(component.showExpectedCash()).toBeFalse();
  });
});

/**
 * QUI-1171 (ronda 1): lo que ve la persona en el modal real. Con el ajuste
 * apagado no aparece ninguna cifra del esperado: ni el resumen, ni el banner
 * de cambio durante el conteo, ni el monto del botón «Confirmar cierre».
 */
describe('PosSessionCloseModalComponent — DOM del arqueo ciego (QUI-1171)', () => {
  const pos = signal<unknown>(null);
  const settingsRefresh = jasmine.createSpy('getSettings').and.returnValue(of({}));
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

  const render = async (posSettings: unknown) => {
    pos.set(posSettings);
    settingsRefresh.calls.reset();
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
          useValue: {
            getCashSummary: () => of(summary),
            getPendingOrders: () => of(pending),
          },
        },
        { provide: CashSessionReportPrintService, useValue: {} },
        {
          provide: ToastService,
          useValue: { warning: () => undefined, error: () => undefined, info: () => undefined },
        },
        { provide: PaymentMethodsService, useValue: {} },
        { provide: StoreSettingsService, useValue: { getSettings: settingsRefresh } },
        { provide: StoreSettingsFacade, useValue: { pos } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PosSessionCloseModalComponent);
    fixture.componentRef.setInput('session', { id: 7, status: 'open' });
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    return fixture;
  };

  const text = (el: HTMLElement) => el.textContent ?? '';

  it('con el ajuste apagado no muestra el resumen ni la cifra del esperado', async () => {
    const fixture = await render({ cash_register: { show_expected_cash_on_close: false } });
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector('[data-testid="blind-count-notice"]')).not.toBeNull();
    expect(text(page)).not.toContain('Efectivo Esperado en Caja');
    expect(text(page)).not.toContain('Resumen de Movimientos');
    expect(text(page)).not.toContain('987');
    fixture.destroy();
  });

  it('con el ajuste apagado el banner y el botón de confirmar no llevan montos', async () => {
    const fixture = await render({ cash_register: { show_expected_cash_on_close: false } });
    fixture.componentInstance.staleFrom.set(1000);
    await fixture.whenStable();
    const page = text(fixture.nativeElement as HTMLElement);
    expect(page).toContain('Entró un movimiento en esta caja mientras contabas');
    expect(page).toContain('Confirmar cierre');
    expect(page).not.toContain('El efectivo esperado cambió');
    expect(page).not.toContain('987');
    fixture.destroy();
  });

  it('sin el ajuste (tienda actual) sigue mostrando el resumen y el esperado', async () => {
    const fixture = await render({ cash_register: { enabled: true } });
    const page = fixture.nativeElement as HTMLElement;
    expect(page.querySelector('[data-testid="blind-count-notice"]')).toBeNull();
    expect(text(page)).toContain('Efectivo Esperado en Caja');
    expect(text(page)).toContain('987');
    fixture.destroy();
  });

  it('relee los ajustes de la tienda al abrir (cambios del dueño sin re-login)', async () => {
    const fixture = await render({ cash_register: { enabled: true } });
    expect(settingsRefresh).toHaveBeenCalledWith({ forceRefresh: true });
    fixture.destroy();
  });

  it('no muestra el resumen mientras relee los ajustes al abrir', async () => {
    const settings$ = new Subject<unknown>();
    settingsRefresh.and.returnValue(settings$);
    const fixture = await render({ cash_register: { enabled: true } });
    expect(text(fixture.nativeElement as HTMLElement)).not.toContain('Efectivo Esperado en Caja');
    // Ronda 2 (P3): tampoco se puede cerrar con el ajuste aún sin releer.
    fixture.componentInstance.form
      .get('actual_closing_amount')!
      .setValue(1000, { emitModelToViewChange: false });
    expect(fixture.componentInstance.canClose()).toBeFalse();

    settings$.next({});
    settings$.complete();
    await fixture.whenStable();
    expect(text(fixture.nativeElement as HTMLElement)).toContain('Efectivo Esperado en Caja');
    settingsRefresh.and.returnValue(of({}));
    fixture.destroy();
  });
});
