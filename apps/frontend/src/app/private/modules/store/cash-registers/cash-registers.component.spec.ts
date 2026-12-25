import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { CashRegistersComponent } from './cash-registers.component';
import { PosCashRegisterService } from '../pos/services/pos-cash-register.service';
import { CashSessionReportPrintService } from '../pos/services/cash-session-report-print.service';
import { LocationsService } from '../inventory/services/locations.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { DialogService, ToastService } from '../../../../shared/components/index';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';

/** QUI-1228: cajas, sesiones y cierres en un solo módulo. */
describe('CashRegistersComponent — Cajas, Sesiones y Cierres', () => {
  const open = { id: 1, status: 'open', register: { name: 'Caja 1' } };
  const closed = {
    id: 2,
    status: 'closed',
    register: { name: 'Caja 2' },
    closed_at: '2026-12-20T15:00:00Z',
  };
  let getSessionHistory: jasmine.Spy;
  let difference$: Observable<number>;

  beforeEach(() => (difference$ = of(0)));

  const create = (): CashRegistersComponent => {
    getSessionHistory = jasmine
      .createSpy('getSessionHistory')
      .and.callFake((params: { status?: string }) =>
        of({ data: params.status === 'closed' ? [closed] : [open, closed], meta: {} }),
      );
    TestBed.overrideComponent(CashRegistersComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [CashRegistersComponent],
      providers: [
        provideRouter([]),
        {
          provide: PosCashRegisterService,
          useValue: {
            getCashRegisters: () => of([]),
            getSessionHistory,
            getDifferenceTotal: () => difference$,
          },
        },
        { provide: LocationsService, useValue: { getLocations: () => of({ data: [] }) } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (value: number) => `$${value}` },
        },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj('ToastService', ['error', 'success', 'warning']),
        },
        { provide: DialogService, useValue: {} },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal({}) } },
      ],
    });
    return TestBed.createComponent(CashRegistersComponent).componentInstance;
  };

  it('tiene las tres pestañas y abre en Cajas', () => {
    const component = create();
    expect(component.tabs.map((tab) => tab.label)).toEqual(['Cajas', 'Sesiones', 'Cierres']);
    expect(component.active_tab()).toBe('registers');
    expect(getSessionHistory).toHaveBeenCalledOnceWith({ limit: 50 });
  });

  it('«Diferencia Total» dice si falta o sobra, sobre todos los cierres', () => {
    const card = (total: Observable<number>) => {
      difference$ = total;
      TestBed.resetTestingModule();
      const component = create();
      return [(component as any).total_difference_display(), (component as any).total_difference_note?.()];
    };
    expect(card(of(-22552826))).toEqual(['$-22552826', 'Falta · todos los cierres']);
    expect(card(of(5000))).toEqual(['+$5000', 'Sobra · todos los cierres']);
    expect(card(of(0))).toEqual(['$0', 'Todos los cierres']);
    // Si falla la consulta no se inventa una suma parcial.
    expect(card(throwError(() => new Error('500')))).toEqual(['—', 'Todos los cierres']);
  });

  it('Sesiones sigue mostrando todas; Cierres solo las cerradas, con su fecha de cierre', () => {
    const component = create();
    component.onTabChange('sessions');
    expect(component.filtered_sessions().map((session) => session.id)).toEqual([1, 2]);

    component.onTabChange('closings');
    expect(getSessionHistory).toHaveBeenCalledWith({ status: 'closed', limit: 50 });
    expect(component.filtered_sessions().map((session) => session.id)).toEqual([2]);
    expect(component.session_view().columns.map((column) => column.key)).toContain('closed_at');
    // Los indicadores de arriba no cambian al pasar de pestaña.
    expect(component.open_sessions_count()).toBe(1);
  });

  it('un resumen con IA nuevo queda en la fila sin volver a pedir la lista', () => {
    const component = create();
    component.onTabChange('closings');
    getSessionHistory.calls.reset();
    component.onAiSummaryChange({ sessionId: 2, summary: 'Nuevo' });
    expect(component.closings()[0].ai_summary).toBe('Nuevo');
    expect(component.sessions().map((session) => session.ai_summary)).toEqual([undefined, 'Nuevo']);
    expect(getSessionHistory).not.toHaveBeenCalled();
  });

  it('el rango de apertura se le pide al servidor y no mueve los indicadores', () => {
    const component = create();
    const range = { date_from: '2026-12-01T08:00', date_to: '2026-12-05T17:30' };
    component.onTabChange('sessions');
    getSessionHistory.and.returnValue(of({ data: [closed], meta: {} }));
    component.onSessionsFilterChange(range);

    expect(getSessionHistory).toHaveBeenCalledWith({ limit: 50, ...range });
    expect(component.filtered_sessions().map((session) => session.id)).toEqual([2]);
    expect(component.open_sessions_count()).toBe(1);

    component.onTabChange('closings');
    expect(getSessionHistory).toHaveBeenCalledWith({ status: 'closed', limit: 50, ...range });

    component.onTabChange('sessions');
    component.onSessionsFilterChange({});
    expect(component.filtered_sessions().map((session) => session.id)).toEqual([1, 2]);
  });

  it('un solo extremo también se le pide al servidor', () => {
    const component = create();
    component.onTabChange('sessions');
    for (const only of [{ date_from: '2026-12-01T08:00' }, { date_to: '2026-12-05' }]) {
      component.onSessionsFilterChange({ date_from: null, date_to: null, ...only });
      expect(getSessionHistory.calls.mostRecent().args[0]).toEqual({ limit: 50, ...only });
    }
  });

  it('más de 50 sesiones: se pasa de página en el servidor sin mover los indicadores', () => {
    const component = create();
    const range = { date_from: '2026-12-01', date_to: '2026-12-31' };
    const older = { id: 3, status: 'closed', register: { name: 'Caja 3' } };
    component.onTabChange('sessions');
    getSessionHistory.and.returnValue(of({ data: [older], meta: { total: 120 } }));
    component.onSessionsFilterChange(range);
    expect(component.session_total_pages()).toBe(3);
    expect(component.session_count()).toBe(120);

    component.onSessionsPageChange(2);
    expect(getSessionHistory.calls.mostRecent().args[0]).toEqual({ limit: 50, page: 2, ...range });
    expect(component.session_view().page).toBe(2);
    expect(component.open_sessions_count()).toBe(1);

    component.onTabChange('closings');
    component.onSessionsPageChange(3);
    expect(getSessionHistory.calls.mostRecent().args[0]).toEqual({
      status: 'closed',
      limit: 50,
      page: 3,
      ...range,
    });

    // Cambiar el rango vuelve a la primera página de las dos pestañas.
    component.onSessionsFilterChange({});
    expect(getSessionHistory.calls.mostRecent().args[0]).toEqual({ status: 'closed', limit: 50 });
    component.onTabChange('sessions');
    expect(component.session_view().page).toBe(1);
  });
});
