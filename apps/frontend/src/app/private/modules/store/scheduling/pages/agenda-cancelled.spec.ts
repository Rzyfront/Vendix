import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { SchedulingAgendaPageComponent } from './scheduling-agenda-page/scheduling-agenda-page.component';
import { SchedulingListPageComponent } from './scheduling-list-page/scheduling-list-page.component';
import { SchedulingApiService } from '../services/scheduling-api.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../../shared/components/index';
import { ProductionSseService } from '../../restaurant-ops/production/services/production-sse.service';
import { RescheduleRequestsCounterService } from '../services/reschedule-requests-counter.service';
import { SHOW_CANCELLED_KEY } from '../utils/cancelled-visibility.util';
import type {
  SchedulingEvent,
  SchedulingQuery,
  SchedulingSources,
  SchedulingStatusGroup,
} from '../interfaces/scheduling.interface';

const ALL: SchedulingStatusGroup[] = [
  'pending',
  'confirmed',
  'in_progress',
  'completed',
  'cancelled',
  'no_show',
];
const WITHOUT_CANCELLED = ALL.filter((g) => g !== 'cancelled');

const SOURCES: SchedulingSources = {
  timezone: 'America/Bogota',
  // Lunes con una cita cancelada (criterio de aceptación del ticket).
  today: '2026-12-07',
  types: [{ value: 'booking', label: 'Reserva de servicio' }],
  status_groups: ALL.map((value) => ({ value, label: value })),
  staff: [],
  assignees: [],
};

function event(id: number, group: SchedulingStatusGroup): SchedulingEvent {
  return {
    id: `booking:${id}`,
    type: 'booking',
    type_label: 'Reserva de servicio',
    source_id: id,
    reference: `R${id}`,
    title: 'Corte',
    start: '2026-12-07T14:00:00.000Z',
    end: '2026-12-07T15:00:00.000Z',
    date: '2026-12-07',
    local_start: '09:00',
    end_date: '2026-12-07',
    local_end: '10:00',
    status: group,
    status_label: group,
    status_group: group,
    staff: null,
    customer: { id: 1, name: 'Ana' },
    order_id: null,
    detail: null,
  };
}

/** Backend falso: filtra por `status_groups` como el real. */
const DB = [event(1, 'confirmed'), event(2, 'cancelled')];
function filtered(query: SchedulingQuery): SchedulingEvent[] {
  return DB.filter((e) => !query.status_groups?.length || query.status_groups.includes(e.status_group));
}

let calendarCalls: SchedulingQuery[];
let eventsCalls: SchedulingQuery[];
let savedSettings: unknown[];
let savedOptions: unknown[];

function setup(userSettings: unknown = null) {
  calendarCalls = [];
  eventsCalls = [];
  savedSettings = [];
  savedOptions = [];
  localStorage.removeItem('vendix_agenda_show_cancelled');
  const api = {
    getSources: () => of(SOURCES),
    getCalendar: (q: SchedulingQuery) => {
      calendarCalls.push(q);
      return of({ data: filtered(q), truncated: false, types: ['booking'], availability: [] });
    },
    getEvents: (q: SchedulingQuery) => {
      eventsCalls.push(q);
      const data = filtered(q);
      return of({ data, meta: { total: data.length, page: 1, limit: 20, totalPages: 1 } });
    },
  };
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: SchedulingApiService, useValue: api },
      {
        provide: AuthFacade,
        useValue: {
          isServiceIndustry: signal(false),
          userSettings: signal(userSettings),
          updateUserSettings: (s: unknown, o?: unknown) => {
            savedSettings.push(s);
            savedOptions.push(o);
          },
          hasPermission: () => true,
        },
      },
      { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      { provide: ToastService, useValue: { error: () => {}, warning: () => {} } },
      { provide: ProductionSseService, useValue: { listenForStore: () => {} } },
      { provide: RescheduleRequestsCounterService, useValue: { count: signal(0), watch: () => {} } },
    ],
  });
  // Solo la lógica de consulta: sin plantilla (sus hijos se prueban en su módulo).
  for (const cmp of [SchedulingAgendaPageComponent, SchedulingListPageComponent]) {
    TestBed.overrideComponent(cmp, { set: { template: '', imports: [] } });
  }
}

describe('Agenda: canceladas ocultas por defecto (ticket C)', () => {
  afterEach(() => localStorage.removeItem('vendix_agenda_show_cancelled'));

  describe('Calendario', () => {
    it('la agenda del lunes no muestra la cita cancelada; al activar el filtro, sí', () => {
      setup();
      const page = TestBed.createComponent(SchedulingAgendaPageComponent).componentInstance;
      expect(calendarCalls.at(-1)?.status_groups).toEqual(WITHOUT_CANCELLED);
      expect(page.events().map((e) => e.status_group)).toEqual(['confirmed']);

      page.onFilterChange({ [SHOW_CANCELLED_KEY]: 'true' });
      expect(calendarCalls.at(-1)?.status_groups).toBeUndefined();
      expect(page.events().map((e) => e.status_group)).toEqual(['confirmed', 'cancelled']);
      // Se recuerda por usuario y por vista.
      expect(savedSettings.length).toBe(1);
      expect(JSON.stringify(savedSettings[0])).toContain('"agenda_show_cancelled":{"calendario":true}');
      // Alternar la casilla no muestra «Configuración actualizada correctamente».
      expect(savedOptions[0]).toEqual({ silent: true });
    });

    it('al buscar con canceladas ocultas avisa «Hay N canceladas ocultas»', () => {
      setup();
      const page = TestBed.createComponent(SchedulingAgendaPageComponent).componentInstance;
      expect(page.hiddenCancelled()).toBe(0);
      page.onSearch('Ana');
      expect(calendarCalls.some((q) => q.search === 'Ana' && q.status_groups?.join() === 'cancelled')).toBeTrue();
      expect(page.hiddenCancelled()).toBe(1);
      expect(page.hiddenCancelledText()).toBe('Hay 1 cancelada oculta');

      page.showCancelled();
      expect(page.hiddenCancelled()).toBe(0);
      expect(page.events().length).toBe(2);
    });

    it('«Limpiar» conserva la preferencia y abre con ella la próxima vez', () => {
      setup({ config: { preferences: { agenda_show_cancelled: { calendario: true } } } });
      const page = TestBed.createComponent(SchedulingAgendaPageComponent).componentInstance;
      expect(page.events().length).toBe(2);
      page.clearFilters();
      expect(page.filterValues()).toEqual({ [SHOW_CANCELLED_KEY]: 'true' });
      expect(calendarCalls.at(-1)?.status_groups).toBeUndefined();
    });
  });

  describe('Programación (lista)', () => {
    it('la lista no muestra ni cuenta canceladas; al activar el filtro, sí', () => {
      setup();
      const page = TestBed.createComponent(SchedulingListPageComponent).componentInstance;
      expect(eventsCalls.at(-1)?.status_groups).toEqual(WITHOUT_CANCELLED);
      expect(page.rows().length).toBe(1);
      expect(page.totalItems()).toBe(1);
      expect(page.hasFilters()).toBeFalse();

      page.onFilterChange({ [SHOW_CANCELLED_KEY]: 'true' });
      expect(page.rows().length).toBe(2);
      expect(page.totalItems()).toBe(2);
      // La casilla es preferencia, no un filtro que vacíe la lista.
      expect(page.hasFilters()).toBeFalse();
    });

    it('al buscar con canceladas ocultas cuenta las que coinciden', () => {
      setup();
      const page = TestBed.createComponent(SchedulingListPageComponent).componentInstance;
      page.onSearch('Ana');
      const countCall = eventsCalls.find((q) => q.status_groups?.join() === 'cancelled');
      expect(countCall).toEqual(jasmine.objectContaining({ search: 'Ana', page: 1, limit: 1 }));
      expect(page.hiddenCancelled()).toBe(1);
      expect(page.hiddenCancelledText()).toBe('Hay 1 cancelada oculta');
    });

    it('elegir «Cancelado» en Estado las muestra sin aviso', () => {
      setup();
      const page = TestBed.createComponent(SchedulingListPageComponent).componentInstance;
      page.onSearch('Ana');
      page.onFilterChange({ status_groups: ['cancelled'] });
      expect(eventsCalls.at(-1)?.status_groups).toEqual(['cancelled']);
      expect(page.rows().map((e) => e.status_group)).toEqual(['cancelled']);
      expect(page.hiddenCancelled()).toBe(0);
    });
  });
});
