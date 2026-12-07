import { TestBed } from '@angular/core/testing';
import { EventCalendarComponent, countByType } from './event-calendar.component';
import type { SchedulingEvent } from '../../interfaces/scheduling.interface';

function ev(id: string, type: SchedulingEvent['type'], start: string, end: string, minutes: number): SchedulingEvent {
  const startIso = `2026-11-25T${start}:00.000Z`;
  return {
    id,
    type,
    type_label: { booking: 'Reserva de servicio', scheduled_order: 'Pedido programado', crm_task: 'Tarea' }[type],
    source_id: 1,
    reference: id,
    title: id,
    start: startIso,
    end: new Date(Date.parse(startIso) + minutes * 60_000).toISOString(),
    date: '2026-11-25',
    local_start: start,
    end_date: '2026-11-25',
    local_end: end,
    status: 'confirmed',
    status_label: 'Confirmada',
    status_group: 'confirmed',
    staff: null,
    customer: null,
    order_id: null,
    detail: null,
  };
}

/** QUI-1101: una reserva larga, un pedido programado y una tarea a la misma hora. */
const EVENTS = [
  ev('booking:1', 'booking', '08:00', '18:00', 600),
  ev('scheduled_order:2', 'scheduled_order', '09:00', '10:00', 60),
  ev('crm_task:3', 'crm_task', '09:00', '09:30', 30),
];

function render(view: 'day' | 'month') {
  const fixture = TestBed.createComponent(EventCalendarComponent);
  fixture.componentRef.setInput('view', view);
  fixture.componentRef.setInput('anchor', '2026-11-25');
  fixture.componentRef.setInput('timezone', 'America/Bogota');
  fixture.componentRef.setInput('events', EVENTS);
  fixture.detectChanges();
  return fixture;
}

describe('EventCalendarComponent (QUI-1101)', () => {
  it('Día: los tres tipos se ven con su estilo, lo corto encima y cada uno abre su detalle', () => {
    const fixture = render('day');
    const clicked: string[] = [];
    fixture.componentInstance.eventClick.subscribe((e) => clicked.push(e.id));
    const blocks = Array.from(fixture.nativeElement.querySelectorAll('.ev-block')) as HTMLButtonElement[];
    const byType = Object.fromEntries(blocks.map((b) => [b.dataset['type'], b]));
    expect(Object.keys(byType).sort()).toEqual(['booking', 'crm_task', 'scheduled_order']);
    const z = (type: string) => Number(byType[type].style.zIndex);
    expect(z('booking')).toBeLessThan(z('scheduled_order'));
    expect(z('scheduled_order')).toBeLessThan(z('crm_task'));
    const left = (type: string) => parseFloat(byType[type].style.left);
    expect(left('booking')).toBe(0);
    expect(left('scheduled_order')).toBeGreaterThan(0);
    expect(left('crm_task')).toBeGreaterThan(left('scheduled_order'));
    blocks.forEach((b) => b.click());
    expect(clicked.sort()).toEqual(['booking:1', 'crm_task:3', 'scheduled_order:2']);
  });

  it('Mes: el conteo del día se separa por tipo', () => {
    expect(countByType(EVENTS)).toEqual([
      { type: 'booking', count: 1 },
      { type: 'scheduled_order', count: 1 },
      { type: 'crm_task', count: 1 },
    ]);
    expect(countByType([EVENTS[0], EVENTS[0]])).toEqual([{ type: 'booking', count: 2 }]);
    const fixture = render('month');
    const counts = Array.from(fixture.nativeElement.querySelectorAll('[data-type-count]')) as HTMLElement[];
    expect(counts.map((c) => `${c.dataset['typeCount']}:${c.textContent?.trim()}`)).toEqual([
      'booking:1',
      'scheduled_order:1',
      'crm_task:1',
    ]);
  });
});
