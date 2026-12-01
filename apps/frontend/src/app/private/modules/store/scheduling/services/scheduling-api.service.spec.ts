import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { SchedulingApiService } from './scheduling-api.service';

describe('Agenda unificada F1 — cada parte solo con su key del panel', () => {
  let open: string[];
  let api: SchedulingApiService;
  let http: HttpTestingController;

  beforeEach(() => {
    open = [];
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: MenuFilterService,
          useValue: { openAnyOfKeys: (keys: string[]) => keys.filter((k) => open.includes(k)) },
        },
      ],
    });
    api = TestBed.inject(SchedulingApiService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const SOURCES = {
    timezone: 'America/Bogota',
    today: '2026-11-25',
    types: [
      { value: 'booking', label: 'Reserva de servicio' },
      { value: 'scheduled_order', label: 'Pedido programado' },
    ],
    status_groups: [],
    staff: [{ id: 3, name: 'Ana' }],
    assignees: [{ id: 12, name: 'Luis' }],
  };

  it('con solo pedidos abiertos, las fuentes y el personal de reservas desaparecen', () => {
    open = ['orders_scheduled'];
    let result: any;
    api.getSources().subscribe((s) => (result = s));
    http.expectOne((r) => r.url.endsWith('/store/scheduling/sources')).flush({ success: true, data: SOURCES });
    expect(result.types.map((t: any) => t.value)).toEqual(['scheduled_order']);
    expect(result.staff).toEqual([]);
  });

  it('las consultas piden solo los tipos abiertos aunque la pantalla no filtre', () => {
    open = ['orders_reservations'];
    api.getEvents({ page: 1 }).subscribe();
    const events = http.expectOne((r) => r.url.endsWith('/store/scheduling/events'));
    expect(events.request.params.get('types')).toBe('booking');
    events.flush({ data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 0 } });

    api.getCalendar({ from: '2026-11-23', to: '2026-11-29', types: ['booking', 'scheduled_order'] }).subscribe();
    const calendar = http.expectOne((r) => r.url.endsWith('/store/scheduling/calendar'));
    expect(calendar.request.params.get('types')).toBe('booking');
    calendar.flush({ success: true, data: { data: [], truncated: false, types: [] } });
  });

  it('con las dos abiertas no recorta nada', () => {
    open = ['orders_reservations', 'orders_scheduled'];
    let result: any;
    api.getSources().subscribe((s) => (result = s));
    http.expectOne((r) => r.url.endsWith('/store/scheduling/sources')).flush({ success: true, data: SOURCES });
    expect(result.types.length).toBe(2);
    expect(result.staff.length).toBe(1);
  });

  it('tareas: entran con customers_tasks y solo entonces se ofrecen sus responsables', () => {
    const withTasks = {
      ...SOURCES,
      types: [...SOURCES.types, { value: 'crm_task', label: 'Tarea' }],
    };
    open = ['orders_reservations'];
    let closed: any;
    api.getSources().subscribe((s) => (closed = s));
    http.expectOne((r) => r.url.endsWith('/store/scheduling/sources')).flush({ success: true, data: withTasks });
    expect(closed.types.map((t: any) => t.value)).toEqual(['booking']);
    expect(closed.assignees).toEqual([]);

    open = ['customers_tasks'];
    let opened: any;
    api.getSources().subscribe((s) => (opened = s));
    http.expectOne((r) => r.url.endsWith('/store/scheduling/sources')).flush({ success: true, data: withTasks });
    expect(opened.types.map((t: any) => t.value)).toEqual(['crm_task']);
    expect(opened.assignees).toEqual([{ id: 12, name: 'Luis' }]);
    expect(opened.staff).toEqual([]);

    api.getCalendar({ from: '2026-11-23', to: '2026-11-29', assignee_ids: [12] }).subscribe();
    const calendar = http.expectOne((r) => r.url.endsWith('/store/scheduling/calendar'));
    expect(calendar.request.params.get('types')).toBe('crm_task');
    expect(calendar.request.params.get('assignee_ids')).toBe('12');
    calendar.flush({ success: true, data: { data: [], truncated: false, types: [] } });
  });

  it('N2: un filtro de tipo que solo trae tipos cerrados no consulta sin filtro', () => {
    open = ['orders_reservations'];
    let list: any;
    api.getEvents({ page: 2, limit: 10, types: ['scheduled_order'] }).subscribe((r) => (list = r));
    let cal: any;
    api.getCalendar({ from: '2026-11-23', to: '2026-11-29', types: ['scheduled_order'] }).subscribe((r) => (cal = r));
    http.expectNone((r) => r.url.includes('/store/scheduling/'));
    expect(list.data).toEqual([]);
    expect(list.meta.total).toBe(0);
    expect(cal.data).toEqual([]);
  });
});
