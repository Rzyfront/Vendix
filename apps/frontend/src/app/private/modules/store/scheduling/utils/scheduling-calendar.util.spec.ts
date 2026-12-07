import {
  FULL_DAY_RANGE,
  continuationsByDay,
  calendarFocusKey,
  focusScrollTop,
  nowLinePercent,
  storeClock,
  availabilityByDay,
  offHourBands,
  filterValuesToQuery,
  hourRangeFor,
  eventDurationMinutes,
  layoutDay,
  monthGrid,
  rangeForView,
  shiftAnchor,
} from './scheduling-calendar.util';
import { buildSchedulingFilters, schedulingConfigActions } from './scheduling-ui.util';
import { fullyCoveredKeys } from '../../reservations/components/calendar/calendar-item-layout.util';
import { schedulingParams } from '../services/scheduling-api.service';
import type { SchedulingEvent, SchedulingSources } from '../interfaces/scheduling.interface';

function ev(id: string, start: string, end: string, extra: Partial<SchedulingEvent> = {}): SchedulingEvent {
  return {
    id,
    type: 'booking',
    type_label: 'Reserva de servicio',
    source_id: 1,
    reference: 'R1',
    title: 'Corte',
    start: '',
    end: '',
    date: '2026-11-23',
    local_start: start,
    end_date: '2026-11-23',
    local_end: end,
    status: 'confirmed',
    status_label: 'Confirmada',
    status_group: 'confirmed',
    staff: null,
    customer: null,
    order_id: null,
    detail: null,
    ...extra,
  };
}

describe('Agenda unificada F1 — cálculo del calendario', () => {
  it('el mes se arma en semanas de lunes a domingo que cubren todo el mes', () => {
    const weeks = monthGrid('2026-11-23');
    expect(weeks[0][0]).toBe('2026-10-26');
    expect(weeks[weeks.length - 1][6]).toBe('2026-12-06');
    expect(weeks.every((w) => w.length === 7)).toBeTrue();
  });

  it('cada vista pide su rango y se mueve una unidad', () => {
    expect(rangeForView('day', '2026-11-23')).toEqual({ from: '2026-11-23', to: '2026-11-23' });
    expect(rangeForView('week', '2026-11-25')).toEqual({ from: '2026-11-23', to: '2026-11-29' });
    expect(rangeForView('month', '2026-11-10')).toEqual({ from: '2026-10-26', to: '2026-12-06' });
    expect(shiftAnchor('month', '2026-01-31', 1)).toBe('2026-02-01');
    expect(shiftAnchor('week', '2026-11-23', -1)).toBe('2026-11-16');
    expect(shiftAnchor('day', '2026-12-31', 1)).toBe('2027-01-01');
  });

  it('la franja horaria se amplía para que quepa todo', () => {
    expect(hourRangeFor([])).toEqual({ start: 420, end: 1260 });
    expect(hourRangeFor([ev('a', '05:30', '06:00'), ev('b', '21:00', '22:15')])).toEqual({
      start: 300,
      end: 1380,
    });
    // Cruza la medianoche: llega al final del día.
    expect(hourRangeFor([ev('c', '22:00', '01:00', { end_date: '2026-11-24' })]).end).toBe(1440);
  });

  it('QUI-1101: lo corto va encima de lo largo, a su hora real y sin tapar nada', () => {
    const placed = layoutDay(
      [ev('a', '09:00', '10:00'), ev('b', '09:30', '10:30'), ev('c', '11:00', '12:00')],
      { start: 480, end: 1080 },
    );
    const byId = Object.fromEntries(placed.map((p) => [p.event.id, p]));
    // Hora real: nunca se mueve.
    expect(byId['a'].top).toBeCloseTo(10, 5);
    expect(byId['a'].height).toBeCloseTo(10, 5);
    // Solapados: el segundo queda corrido a la derecha, encima del primero.
    expect(byId['a'].left).toBe(0);
    expect(byId['b'].left).toBeGreaterThan(0);
    expect(byId['b'].layer).toBeGreaterThan(byId['a'].layer);
    expect(byId['b'].left + byId['b'].width).toBeCloseTo(100, 5);
    // Sin cruces: ancho completo.
    expect(byId['c'].left).toBe(0);
    expect(byId['c'].width).toBe(100);
  });

  it('QUI-1101: reserva larga, pedido programado y tarea a la misma hora se ven y se pueden tocar', () => {
    const placed = layoutDay(
      [
        ev('booking:1', '08:00', '18:00', { start: '2026-11-23T13:00:00Z', end: '2026-11-23T23:00:00Z' }),
        ev('scheduled_order:2', '09:00', '10:00', {
          type: 'scheduled_order',
          start: '2026-11-23T14:00:00Z',
          end: '2026-11-23T15:00:00Z',
        }),
        ev('crm_task:3', '09:00', '09:30', {
          type: 'crm_task',
          start: '2026-11-23T14:00:00Z',
          end: '2026-11-23T14:30:00Z',
        }),
      ],
      FULL_DAY_RANGE,
      30,
      '2026-11-23',
    );
    const byId = Object.fromEntries(placed.map((p) => [p.event.id, p]));
    // Orden de pintado por duración: la reserva larga abajo, la tarea arriba.
    expect(byId['booking:1'].layer).toBeLessThan(byId['scheduled_order:2'].layer);
    expect(byId['scheduled_order:2'].layer).toBeLessThan(byId['crm_task:3'].layer);
    // Cada uno deja una franja visible: nadie queda 100 % cubierto.
    expect(byId['booking:1'].left).toBeLessThan(byId['scheduled_order:2'].left);
    expect(byId['scheduled_order:2'].left).toBeLessThan(byId['crm_task:3'].left);
    expect(
      fullyCoveredKeys(
        placed.map((p) => ({
          key: p.event.id,
          top: p.top,
          height: p.height,
          durationMinutes: eventDurationMinutes(p.event),
          headerHeight: 0,
          left: p.left,
          width: p.width,
          layer: p.layer,
          overlapsBelow: p.left > 0,
        })),
      ),
    ).toEqual([]);
  });

  it('QUI-1101: la duración cuenta los días de una reserva de varios días', () => {
    // Sin ISO: se calcula con fecha y hora locales.
    expect(eventDurationMinutes(ev('a', '10:00', '10:00', { end_date: '2026-11-25' }))).toBe(2 * 24 * 60);
    expect(
      eventDurationMinutes(ev('b', '22:00', '02:00', { start: '2026-11-24T03:00:00Z', end: '2026-11-24T07:00:00Z' })),
    ).toBe(240);
  });

  it('los filtros del dropdown se traducen a la query del backend', () => {
    expect(
      filterValuesToQuery({
        types: ['booking'],
        status_groups: ['pending', 'confirmed'],
        staff_ids: ['3', 'x'],
        date_start: '2026-11-01',
        date_end: null,
        show: 'all',
      }),
    ).toEqual({
      types: ['booking'],
      status_groups: ['pending', 'confirmed'],
      staff_ids: [3],
      from: '2026-11-01',
    });
    expect(filterValuesToQuery({})).toEqual({});
    // Responsables de tareas (usuarios): lista aparte de los prestadores.
    expect(
      filterValuesToQuery({ staff_ids: ['3'], assignee_ids: ['12', '15', '0', 'x'] }),
    ).toEqual({ staff_ids: [3], assignee_ids: [12, 15] });
    expect(filterValuesToQuery({ assignee_ids: '12' })).toEqual({ assignee_ids: [12] });
    expect(
      schedulingParams({ types: ['booking', 'scheduled_order'], search: '', page: 2 }).toString(),
    ).toBe('types=booking,scheduled_order&page=2');
  });

  it('solo muestra los filtros que aportan y los accesos de los módulos activos', () => {
    const sources: SchedulingSources = {
      timezone: 'America/Bogota',
      today: '2026-11-23',
      types: [{ value: 'scheduled_order', label: 'Pedido programado' }],
      status_groups: [{ value: 'pending', label: 'Pendiente' }],
      staff: [],
      assignees: [],
    };
    const keys = buildSchedulingFilters(sources, { withDateRange: true, withShow: false }).map(
      (f) => f.key,
    );
    expect(keys).toEqual(['status_groups', 'date']);
    // Programación mira hacia adelante: los presets del periodo llegan al cierre.
    const date = buildSchedulingFilters(sources, { withDateRange: true, withShow: false }).find(
      (f) => f.key === 'date',
    );
    expect(date?.presetRange).toBe('fullPeriod');
    const both = buildSchedulingFilters(
      {
        ...sources,
        types: [...sources.types, { value: 'booking', label: 'Reserva de servicio' }],
        staff: [{ id: 3, name: 'Ana' }],
      },
      { withDateRange: false, withShow: true },
    ).map((f) => f.key);
    expect(both).toEqual(['show', 'types', 'status_groups', 'staff_ids']);
    // Con tareas: el filtro de responsables, aparte del de prestadores.
    const withTasks = buildSchedulingFilters(
      {
        ...sources,
        types: [...sources.types, { value: 'crm_task', label: 'Tarea' }],
        assignees: [{ id: 12, name: 'Luis' }],
      },
      { withDateRange: false, withShow: false },
    );
    expect(withTasks.map((f) => f.key)).toEqual(['types', 'status_groups', 'assignee_ids']);
    expect(withTasks.find((f) => f.key === 'assignee_ids')).toEqual(
      jasmine.objectContaining({
        label: 'Responsable de tareas',
        type: 'multi-select',
        options: [{ value: '12', label: 'Luis' }],
      }),
    );

    const onlyOrders = schedulingConfigActions({ bookings: false, scheduled: true, service: false });
    expect(onlyOrders.map((a) => a.action)).toEqual([
      '/admin/scheduled-orders/day',
      '/admin/scheduled-orders/production',
    ]);
    const service = schedulingConfigActions({ bookings: true, scheduled: false, service: true });
    expect(service.map((a) => a.action)).toContain('/admin/orders/agenda?tab=configuracion&seccion=equipo');
    expect(service.map((a) => a.action)).toContain('/admin/orders/agenda?tab=cola');
    expect(service.map((a) => a.action)).toContain('/admin/services/stations');

    // Las pantallas que antes repetía la rejilla «Otras pantallas» siguen
    // alcanzables desde el menú de acciones de Agenda.
    const everyScreen = schedulingConfigActions({ bookings: true, scheduled: true, service: true }).map(
      (a) => a.action,
    );
    for (const route of [
      '/admin/reservations/reschedule-requests',
      '/admin/reservations/payment-requests',
      '/admin/reservations/reminders',
      '/admin/services/stations',
      '/admin/scheduled-orders/day',
      '/admin/scheduled-orders/production',
    ]) {
      expect(everyScreen).withContext(route).toContain(route);
    }
  });

  it('une la disponibilidad de los prestadores y sombrea lo que queda fuera', () => {
    const days = availabilityByDay([
      { staff_id: 3, date: '2026-11-23', windows: [{ start: '08:00', end: '12:00' }, { start: '14:00', end: '18:00' }], unavailable: false, reason: null },
      { staff_id: 4, date: '2026-11-23', windows: [{ start: '11:00', end: '15:00' }], unavailable: false, reason: null },
      { staff_id: 3, date: '2026-11-24', windows: [], unavailable: true, reason: 'Vacaciones' },
      { staff_id: 4, date: '2026-11-24', windows: [], unavailable: true, reason: 'Incapacidad' },
    ]);
    expect(days.get('2026-11-23')).toEqual({
      windows: [{ start: 480, end: 1080 }],
      blocked: false,
      reasons: [],
    });
    expect(days.get('2026-11-24')).toEqual({ windows: [], blocked: true, reasons: ['Vacaciones', 'Incapacidad'] });

    const range = { start: 420, end: 1260 }; // 07:00–21:00
    const bands = offHourBands(days.get('2026-11-23'), range);
    expect(bands.length).toBe(2);
    expect(bands[0].top).toBeCloseTo(0, 5);
    expect(bands[0].height).toBeCloseTo((60 / 840) * 100, 5);
    expect(bands[1].top).toBeCloseTo((660 / 840) * 100, 5);
    // Día bloqueado: todo sombreado. Sin datos de disponibilidad: nada.
    expect(offHourBands(days.get('2026-11-24'), range)).toEqual([{ top: 0, height: 100 }]);
    expect(offHourBands(undefined, range)).toEqual([]);
  });
});

describe('Agenda 24 h — línea de ahora, foco y reservas nocturnas', () => {
  it('Semana y Día cubren las 24 horas', () => {
    expect(FULL_DAY_RANGE).toEqual({ start: 0, end: 1440 });
  });

  it('la línea de ahora se ubica en la franja y desaparece fuera de ella', () => {
    expect(nowLinePercent(720, FULL_DAY_RANGE)).toBe(50);
    expect(nowLinePercent(0, FULL_DAY_RANGE)).toBe(0);
    expect(nowLinePercent(300, { start: 420, end: 1260 })).toBe(-1);
  });

  it('«ahora» se lee en la zona de la tienda, no en la del navegador', () => {
    // 2026-11-24 03:30 UTC = 2026-11-23 22:30 en Bogotá (UTC-5).
    expect(storeClock(new Date('2026-11-24T03:30:00Z'), 'America/Bogota')).toEqual({
      date: '2026-11-23',
      minutes: 22 * 60 + 30,
    });
  });

  it('el foco deja la hora a un tercio del alto visible sin pasarse de los bordes', () => {
    // 1440 px de rejilla, 600 px visibles: 12:00 → 720 - 200 = 520.
    expect(focusScrollTop(720, FULL_DAY_RANGE, 1440, 600)).toBe(520);
    expect(focusScrollTop(30, FULL_DAY_RANGE, 1440, 600)).toBe(0);
    expect(focusScrollTop(1435, FULL_DAY_RANGE, 1440, 600)).toBe(840);
  });

  it('sin hoy a la vista, vuelve a enfocar cuando llegan los eventos', () => {
    const days = ['2026-11-30', '2026-12-01'];
    const empty = calendarFocusKey('week', days, 0, false, false);
    const loaded = calendarFocusKey('week', days, 0, false, true);
    expect(loaded).not.toBe(empty);
    // Con hoy a la vista el foco es «ahora»: la llegada de eventos no lo mueve.
    expect(calendarFocusKey('week', days, 0, true, false)).toBe(calendarFocusKey('week', days, 0, true, true));
    // Otra semana o el botón «Hoy» siguen pidiendo foco nuevo.
    expect(calendarFocusKey('week', ['2026-12-07'], 0, false, true)).not.toBe(loaded);
    expect(calendarFocusKey('week', days, 1, false, true)).not.toBe(loaded);
  });

  it('una reserva 23:00–01:00 también se pinta el día siguiente desde las 00:00', () => {
    const night = ev('n', '23:00', '01:00', { date: '2026-11-23', end_date: '2026-11-24' });
    const plan = ev('p', '09:00', '09:00', { date: '2026-11-23', end_date: '2026-11-27' });
    const exactMidnight = ev('m', '22:00', '00:00', { date: '2026-11-23', end_date: '2026-11-24' });
    const map = continuationsByDay([night, plan, exactMidnight, ev('d', '09:00', '10:00')]);
    expect(map.get('2026-11-24')?.map((e) => e.id)).toEqual(['n']);
    expect(map.size).toBe(1);

    const first = layoutDay([night], FULL_DAY_RANGE, 30, '2026-11-23')[0];
    expect(first.continues).toBeTrue();
    expect(first.continued).toBeFalse();
    expect(first.top).toBeCloseTo((1380 / 1440) * 100, 5);
    expect(first.height).toBeCloseTo((60 / 1440) * 100, 5);

    const second = layoutDay([night], FULL_DAY_RANGE, 30, '2026-11-24')[0];
    expect(second.continued).toBeTrue();
    expect(second.continues).toBeFalse();
    expect(second.top).toBe(0);
    expect(second.height).toBeCloseTo((60 / 1440) * 100, 5);
  });

  it('sin día de columna el cálculo de siempre no cambia', () => {
    const placed = layoutDay([ev('a', '09:00', '10:00')], { start: 480, end: 1080 })[0];
    expect(placed.continued).toBeFalse();
    expect(placed.continues).toBeFalse();
    expect(placed.top).toBeCloseTo(10, 5);
  });
});
