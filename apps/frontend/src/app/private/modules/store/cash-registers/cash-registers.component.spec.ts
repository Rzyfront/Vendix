import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { CashRegistersComponent } from './cash-registers.component';
import {
  CashRegisterSession,
  PosCashRegisterService,
} from '../pos/services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../pos/services/cash-session-report-print.service';
import { DialogService, ToastService } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { LocationsService } from '../inventory/services/locations.service';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { StoreSettingsService } from '../settings/general/services/store-settings.service';

/**
 * QUI-1171 (ronda 2): con arqueo ciego, «Imprimir» en Cajas → Sesiones no
 * debe sacar el resumen («Esperado», «= Debe tener») de una sesión abierta.
 */
describe('CashRegistersComponent — Imprimir con arqueo ciego (QUI-1171)', () => {
  const settings = signal<unknown>(null);
  let getCloseReport: jasmine.Spy;
  let getSettings: jasmine.Spy;
  let print: jasmine.Spy;
  let warning: jasmine.Spy;

  const blind = { pos: { cash_register: { show_expected_cash_on_close: false } } };
  const visible = { pos: { cash_register: { show_expected_cash_on_close: true } } };

  const create = (initial: unknown, refreshed: unknown = initial) => {
    settings.set(initial);
    getCloseReport = jasmine.createSpy('getCloseReport').and.returnValue(of({ id: 1 }));
    // La relectura publica los ajustes en el store, como el servicio real.
    getSettings = jasmine.createSpy('getSettings').and.callFake(() => {
      settings.set(refreshed);
      return of({ success: true, data: refreshed });
    });
    print = jasmine.createSpy('print').and.resolveTo(undefined);
    warning = jasmine.createSpy('warning');
    TestBed.configureTestingModule({
      imports: [CashRegistersComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: PosCashRegisterService,
          useValue: {
            getCloseReport,
            getCashRegisters: () => of([]),
            getSessionHistory: () => of({ data: [] }),
          },
        },
        { provide: LocationsService, useValue: { getLocations: () => of({ data: [] }) } },
        { provide: CashSessionReportPrintService, useValue: { print } },
        { provide: ToastService, useValue: { warning, error: () => undefined } },
        { provide: DialogService, useValue: {} },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
        { provide: StoreSettingsService, useValue: { getSettings } },
        { provide: StoreSettingsFacade, useValue: { settings } },
      ],
    });
    TestBed.overrideComponent(CashRegistersComponent, {
      set: { template: '', imports: [] },
    });
    return TestBed.createComponent(CashRegistersComponent).componentInstance;
  };

  const row = (status: string) => ({ id: 7, status }) as unknown as CashRegisterSession;
  const printAction = (c: CashRegistersComponent) =>
    c.sessions_table_actions.find((a) => a.label === 'Imprimir')!;

  it('ajuste apagado: la acción no aparece en una sesión abierta y sí en una cerrada', () => {
    const c = create(blind);
    expect(printAction(c).show!(row('open'))).toBeFalse();
    expect(printAction(c).show!(row('closed'))).toBeTrue();
  });

  it('ajuste apagado: imprimir una sesión abierta no pide el reporte', async () => {
    const c = create(blind);
    c.onPrintSession(row('open'));
    await Promise.resolve();
    expect(getSettings).toHaveBeenCalledWith({ forceRefresh: true });
    expect(getCloseReport).not.toHaveBeenCalled();
    expect(print).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalled();
  });

  it('el dueño apagó el ajuste tras el login: la relectura bloquea la impresión', async () => {
    const c = create(visible, blind);
    c.onPrintSession(row('open'));
    await Promise.resolve();
    expect(getCloseReport).not.toHaveBeenCalled();
  });

  it('ajuste apagado: una sesión cerrada se imprime como hoy', async () => {
    const c = create(blind);
    c.onPrintSession(row('closed'));
    await Promise.resolve();
    expect(getCloseReport).toHaveBeenCalledWith(7);
    expect(print).toHaveBeenCalled();
  });

  it('ajuste encendido o ausente: una sesión abierta se imprime como hoy', async () => {
    const c = create(null);
    expect(printAction(c).show!(row('open'))).toBeTrue();
    c.onPrintSession(row('open'));
    await Promise.resolve();
    expect(getCloseReport).toHaveBeenCalledWith(7);
    expect(print).toHaveBeenCalled();
  });
});
