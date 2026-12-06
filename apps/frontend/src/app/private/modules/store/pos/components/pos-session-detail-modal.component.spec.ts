import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Observable, Subject, of, throwError } from 'rxjs';
import {
  BLIND_CLOSE_OPEN_NOTICE,
  PosSessionDetailModalComponent,
} from './pos-session-detail-modal.component';
import { PosCashRegisterService } from '../services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../services/cash-session-report-print.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { StoreSettingsService } from '../../settings/general/services/store-settings.service';

/**
 * QUI-1171 — «Cierre de caja ciego». En el POS (`applyBlindClose`) el cajero
 * no ve montos, reportes ni historial. En Cajas registradoras (sin la entrada)
 * el detalle sigue completo para quien tenga acceso al módulo.
 */
describe('PosSessionDetailModalComponent — Cierre de caja ciego (QUI-1171)', () => {
  const pos = signal<unknown>(null);
  let getMovements: jasmine.Spy;
  let getCloseReport: jasmine.Spy;
  let getSettings: jasmine.Spy;

  const movements = [
    { id: 1, type: 'sale', amount: 987654, created_at: '2026-12-06T10:00:00Z', payment_method: 'cash' },
  ];
  const blind = { cash_register: { enabled: true, blind_close: true } };

  const render = async (
    posSettings: unknown,
    opts: {
      status?: string;
      inPos?: boolean;
      settings$?: Observable<unknown>;
      report$?: Observable<unknown>;
      movements?: unknown[];
    } = {},
  ) => {
    pos.set(posSettings);
    getMovements = jasmine
      .createSpy('getMovements')
      .and.returnValue(of(opts.movements ?? movements));
    // Sin reporte: el componente muestra el estado vacío y el test no depende
    // del reporte consolidado.
    getCloseReport = jasmine
      .createSpy('getCloseReport')
      .and.returnValue(opts.report$ ?? of(null));
    getSettings = jasmine.createSpy('getSettings').and.returnValue(opts.settings$ ?? of({}));
    await TestBed.configureTestingModule({
      imports: [PosSessionDetailModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `$ ${v}` },
        },
        { provide: PosCashRegisterService, useValue: { getMovements, getCloseReport } },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: StoreSettingsService, useValue: { getSettings } },
        { provide: StoreSettingsFacade, useValue: { pos } },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(PosSessionDetailModalComponent);
    fixture.componentRef.setInput('session', {
      id: 7,
      status: opts.status ?? 'open',
      opening_amount: 10000,
      difference: -2500,
    });
    if (opts.inPos) fixture.componentRef.setInput('applyBlindClose', true);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    host = fixture.nativeElement as HTMLElement;
    return fixture;
  };

  let host: HTMLElement;
  const pageText = () => host.textContent ?? '';

  it('POS con el flag activo: sin montos, historial, reporte ni «Imprimir»', async () => {
    const fixture = await render(blind, { inPos: true });
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).not.toBeNull();
    expect(pageText()).not.toContain('Ventas');
    expect(pageText()).not.toContain('Reembolsos');
    expect(pageText()).not.toContain('Diferencia');
    expect(pageText()).not.toContain('987');
    expect(pageText()).not.toContain('Imprimir');
    expect(getMovements).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();
    expect(getSettings).toHaveBeenCalledWith({ forceRefresh: true });
    fixture.destroy();
  });

  it('Cajas registradoras con el flag activo: el detalle sigue completo', async () => {
    const fixture = await render(blind, { status: 'closed' });
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).toBeNull();
    expect(pageText()).toContain('Ventas');
    expect(pageText()).toContain('Diferencia');
    expect(pageText()).toContain('987');
    expect(pageText()).toContain('Imprimir');
    expect(getMovements).toHaveBeenCalled();
    expect(getCloseReport).toHaveBeenCalled();
    fixture.destroy();
  });

  it('POS con el flag apagado: el detalle se ve como hoy', async () => {
    const fixture = await render({ cash_register: { enabled: true } }, { inPos: true });
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).toBeNull();
    expect(pageText()).toContain('Ventas');
    expect(pageText()).toContain('987');
    expect(getCloseReport).toHaveBeenCalled();
    fixture.destroy();
  });

  it('POS: no carga cifras mientras relee los ajustes de la tienda', async () => {
    const settings$ = new Subject<unknown>();
    const fixture = await render({ cash_register: { enabled: true } }, { inPos: true, settings$ });
    expect(pageText()).not.toContain('987');
    expect(getMovements).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();

    // Llega la relectura: el dueño activó el cierre ciego → sin cargar.
    pos.set(blind);
    settings$.next({});
    settings$.complete();
    await fixture.whenStable();
    expect(host.querySelector('[data-testid="blind-close-detail-notice"]')).not.toBeNull();
    expect(getMovements).not.toHaveBeenCalled();
    expect(getCloseReport).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('Cajas registradoras, caja abierta con el flag: aviso del 403 en vez de un reporte vacío', async () => {
    const denied = new HttpErrorResponse({
      status: 403,
      error: {
        success: false,
        error_code: 'CASH_SESSION_BLIND_CLOSE_001',
        message: 'El cierre de caja ciego está activo',
      },
    });
    const fixture = await render(blind, {
      status: 'open',
      report$: throwError(() => denied),
      movements: [
        { id: 2, type: 'cash_in', amount: 20000, created_at: '2026-12-06T11:00:00Z' },
      ],
    });
    const notice = host.querySelector('[data-testid="blind-open-notice"]');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain(BLIND_CLOSE_OPEN_NOTICE);
    expect(pageText()).not.toContain('No pudimos cargar el resumen');
    expect(pageText()).not.toContain('Reintentar');
    expect(pageText()).not.toContain('Ventas');
    expect(pageText()).not.toContain('Reembolsos');
    fixture.destroy();
  });

  it('Cajas registradoras, caja abierta: Ventas y Reembolsos no se pintan mientras carga el reporte', async () => {
    const pending = new Subject<unknown>();
    const fixture = await render(blind, {
      status: 'open',
      report$: pending.asObservable(),
      movements: [],
    });
    expect(pageText()).not.toContain('Ventas');
    expect(pageText()).not.toContain('Reembolsos');
    pending.next(null);
    pending.complete();
    await fixture.whenStable();
    expect(pageText()).toContain('Ventas');
    fixture.destroy();
  });

  it('Cajas registradoras, otro error del reporte: sigue el «Reintentar» de hoy', async () => {
    const fixture = await render(blind, {
      status: 'closed',
      report$: throwError(() => new HttpErrorResponse({ status: 500 })),
    });
    expect(host.querySelector('[data-testid="blind-open-notice"]')).toBeNull();
    expect(pageText()).toContain('No pudimos cargar el resumen');
    expect(pageText()).toContain('Ventas');
    fixture.destroy();
  });
});
