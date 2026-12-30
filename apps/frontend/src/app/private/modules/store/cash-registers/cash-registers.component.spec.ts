import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';

import { CashRegistersComponent } from './cash-registers.component';
import {
  CashRegister,
  CashRegisterSession,
  PosCashRegisterService,
} from '../pos/services/pos-cash-register.service';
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
      return [component.total_difference_display(), component.total_difference_note()];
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

/** QUI-1509: ver las desactivadas, activarlas y no desactivar una en uso. */
describe('CashRegistersComponent — activar y desactivar cajas', () => {
  const main = { id: 1, name: 'Principal', code: 'C1', is_active: true, sessions: [] };
  const bar = { id: 2, name: 'Barra', code: 'C2', is_active: true, sessions: [] };
  const old = { id: 3, name: 'Vieja', code: 'C3', is_active: false, sessions: [] };
  const busy = {
    ...bar,
    sessions: [{ id: 9, opened_by_user: { id: 4, first_name: 'Ana', last_name: 'Demo' } }],
  };
  const conflict = (error_code: string, message: string, details: object) =>
    new HttpErrorResponse({ status: 409, error: { error_code, message, details } });

  let rows: object[];
  let api: jasmine.SpyObj<PosCashRegisterService>;
  let toast: jasmine.SpyObj<ToastService>;
  let confirm: jasmine.Spy;

  const create = (registers: object[], accept = true): CashRegistersComponent => {
    rows = registers;
    api = jasmine.createSpyObj<PosCashRegisterService>('PosCashRegisterService', [
      'getCashRegisters',
      'getSessionHistory',
      'getDifferenceTotal',
      'getSessionDetail',
      'createRegister',
      'updateRegister',
      'deleteRegister',
    ]);
    api.getCashRegisters.and.callFake(() => of(rows as CashRegister[]));
    api.getSessionHistory.and.returnValue(of({ data: [], meta: {} }) as never);
    api.getDifferenceTotal.and.returnValue(of(0));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['error', 'success', 'warning', 'info']);
    confirm = jasmine.createSpy('confirm').and.resolveTo(accept);
    TestBed.overrideComponent(CashRegistersComponent, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      imports: [CashRegistersComponent],
      providers: [
        provideRouter([]),
        { provide: PosCashRegisterService, useValue: api },
        { provide: LocationsService, useValue: { getLocations: () => of({ data: [] }) } },
        { provide: CurrencyFormatService, useValue: { format: (value: number) => `$${value}` } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: { confirm } },
        { provide: CashSessionReportPrintService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal({}) } },
      ],
    });
    return TestBed.createComponent(CashRegistersComponent).componentInstance;
  };
  const shown = (component: CashRegistersComponent) =>
    component.filtered_registers().map((register) => register.name);
  const deactivate = async (component: CashRegistersComponent, register: object) => {
    component.confirmDeactivateRegister(register as CashRegister);
    await Promise.resolve();
    await Promise.resolve();
  };

  it('muestra las activas y, con el filtro, las desactivadas', () => {
    const component = create([main, bar, old]);
    expect(api.getCashRegisters).toHaveBeenCalledWith({ include_inactive: true });
    expect(shown(component)).toEqual(['Principal', 'Barra']);
    component.onRegistersFilterChange({ status: 'inactive' });
    expect(shown(component)).toEqual(['Vieja']);
    component.onRegistersFilterChange({});
    expect(shown(component)).toEqual(['Principal', 'Barra']);
  });

  it('sin ninguna activa muestra las desactivadas de una vez', () => {
    const component = create([old]);
    expect(shown(component)).toEqual(['Vieja']);
    expect(component.no_active_registers()).toBeTrue();
    expect(component.registers_filter_values()).toEqual({ status: 'inactive' });
  });

  it('cada fila ofrece «Desactivar» o «Activar», y activar vuelve a la lista normal', () => {
    const component = create([main, old]);
    const labels = (row: object) =>
      component.registers_table_actions
        .filter((action) => action.show?.(row) ?? true)
        .map((action) => action.label);
    expect(labels(main)).toEqual(['Editar', 'Desactivar']);
    expect(labels(old)).toEqual(['Editar', 'Activar']);

    component.onRegistersFilterChange({ status: 'inactive' });
    api.updateRegister.and.callFake(() => {
      rows = [main, { ...old, is_active: true }];
      return of({} as CashRegister);
    });
    component.activateRegister(old);
    expect(api.updateRegister).toHaveBeenCalledOnceWith(3, { is_active: true });
    expect(shown(component)).toEqual(['Principal', 'Vieja']);
  });

  it('solo al desactivar la única activa lo advierte', async () => {
    let component = create([main, bar], false);
    await deactivate(component, main);
    expect(confirm.calls.mostRecent().args[0].message).not.toContain('única caja activa');
    expect(api.deleteRegister).not.toHaveBeenCalled();

    TestBed.resetTestingModule();
    component = create([main, old]);
    api.deleteRegister.and.returnValue(of({}));
    await deactivate(component, main);
    expect(confirm.calls.mostRecent().args[0].message).toContain('única caja activa');
    expect(api.deleteRegister).toHaveBeenCalledOnceWith(1);
  });

  it('con turno abierto no pide desactivar: dice de quién es y lleva a cerrarlo', async () => {
    const component = create([main, busy]);
    const session = { id: 9, status: 'open' } as CashRegisterSession;
    api.getSessionDetail.and.returnValue(of(session));
    await deactivate(component, busy);
    expect(confirm.calls.mostRecent().args[0].message).toContain('Ana Demo');
    expect(api.deleteRegister).not.toHaveBeenCalled();
    expect(component.session_to_close()).toBe(session);
    expect(component.show_close_modal()).toBeTrue();
  });

  it('si abrieron turno después de cargar la lista, usa la respuesta del servidor', async () => {
    const component = create([main, bar]);
    const message = 'La caja "Barra" tiene un turno abierto de Ana Demo. Ciérralo antes de desactivarla.';
    api.deleteRegister.and.returnValue(
      throwError(() => conflict('CASH_REGISTER_OPEN_SESSION_001', message, { session_id: 9 })),
    );
    api.getSessionDetail.and.returnValue(of({ id: 9, status: 'closed' } as CashRegisterSession));
    await deactivate(component, bar);
    await Promise.resolve();
    expect(confirm.calls.mostRecent().args[0].message).toBe(message);
    // Ya lo cerraron mientras tanto: no abre un cierre que fallaría.
    expect(api.getSessionDetail).toHaveBeenCalledOnceWith(9);
    expect(component.show_close_modal()).toBeFalse();
    expect(toast.info).toHaveBeenCalled();
  });

  it('crear con el código de una desactivada ofrece activarla', async () => {
    const component = create([main, old]);
    api.createRegister.and.returnValue(
      throwError(() =>
        conflict('CASH_REGISTER_CODE_INACTIVE_001', 'El código es de otra caja', {
          register_id: 3,
          register_name: 'Vieja',
        }),
      ),
    );
    api.updateRegister.and.returnValue(of({} as CashRegister));
    component.openRegisterModal();
    component.register_form.patchValue({ name: 'Nueva', code: 'C3' });
    component.onSaveRegister();
    await Promise.resolve();
    expect(confirm.calls.mostRecent().args[0].message).toContain('Vieja');
    expect(api.updateRegister).toHaveBeenCalledOnceWith(3, { is_active: true });
    expect(component.show_register_modal()).toBeFalse();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
