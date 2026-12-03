import { TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { Booking } from '../../../interfaces/reservation.interface';
import { CalendarDayViewComponent } from './calendar-day-view.component';

// QUI-971: same layout rule as the week view — a booking starting inside a
// taller same-hour stack is pushed below it instead of covering it.
const DAY = '2026-11-17';

const booking = (
  id: number,
  start: string,
  end: string,
  extra: Partial<Record<'date' | 'end_date', string>> = {},
): Booking =>
  ({
    id,
    status: 'confirmed',
    date: DAY,
    ...extra,
    start_time: start,
    end_time: end,
    customer: { first_name: `Cliente ${id}`, last_name: '' },
    provider: { display_name: `Pro ${id}` },
    product: { name: 'Corte' },
  }) as unknown as Booking;

function rect(el: Element | null): DOMRect {
  expect(el).withContext('element should render').not.toBeNull();
  return (el as Element).getBoundingClientRect();
}

function setup(bookings: Booking[], date = new Date(2026, 10, 17)) {
  TestBed.configureTestingModule({
    providers: [{ provide: StoreSettingsFacade, useValue: { pos: () => null } }],
  });
  const fixture = TestBed.createComponent(CalendarDayViewComponent);
  fixture.componentRef.setInput('bookings', bookings);
  fixture.componentRef.setInput('currentDate', date);
  fixture.componentRef.setInput('slotMinutes', 30);
  const el = fixture.nativeElement as HTMLElement;
  el.style.display = 'block';
  el.style.width = '900px';
  document.body.appendChild(el);
  fixture.detectChanges();
  return { fixture, component: fixture.componentInstance, el };
}

describe('CalendarDayViewComponent (QUI-971 stack layout)', () => {
  afterEach(() => document.querySelectorAll('app-calendar-day-view').forEach((n) => n.remove()));

  it('keeps the "+N más" toggle and every row uncovered by a 10:30 booking', () => {
    const { fixture, el } = setup([
      booking(1, '10:00', '10:30'),
      booking(2, '10:00', '10:30'),
      booking(3, '10:00', '10:30'),
      booking(4, '10:00', '10:30'),
      booking(5, '10:00', '10:30'),
      booking(6, '10:30', '11:00'),
    ]);

    const rows = el.querySelectorAll('.booking-stack .stack-row');
    const more = el.querySelector('.booking-stack .stack-more') as HTMLButtonElement;
    expect(rows.length).toBe(4);
    expect(more.textContent?.trim()).toBe('+1 más');
    const lateTop = rect(el.querySelector('.booking-block')).top;
    expect(lateTop).toBeGreaterThanOrEqual(rect(more).bottom);
    expect(lateTop).toBeGreaterThanOrEqual(rect(rows[3]).bottom);

    more.click();
    fixture.detectChanges();
    const toggle = el.querySelector('.booking-stack .stack-more');
    expect(el.querySelectorAll('.booking-stack .stack-row').length).toBe(5);
    expect(rect(el.querySelector('.booking-block')).top).toBeGreaterThanOrEqual(rect(toggle).bottom);
  });

  it('flags the pushed 10:30 booking with a "↓ 10:30" badge (P2-2)', () => {
    const { el } = setup([
      booking(1, '10:00', '10:30'),
      booking(2, '10:00', '10:30'),
      booking(3, '10:00', '10:30'),
      booking(4, '10:00', '10:30'),
      booking(5, '10:00', '10:30'),
      booking(6, '10:30', '11:00'),
    ]);
    const late = el.querySelector('.booking-block') as HTMLElement;
    expect(late.classList).toContain('is-displaced');
    expect(late.querySelector('.displaced-badge')?.textContent?.trim()).toBe('10:30');
    expect(el.querySelector('.booking-stack')?.classList).not.toContain('is-displaced');
  });

  it('keeps B 10:00–10:30 at 10:00 next to A 09:00–13:00 (P1-1)', () => {
    const a = booking(1, '09:00', '13:00');
    const b = booking(2, '10:00', '10:30');
    const { component, el } = setup([a, b]);
    const placed = component.placedGroups();
    expect(placed.map((p) => p.top)).toEqual([component.getBlockTop(a), component.getBlockTop(b)]);
    expect(placed.map((p) => p.height)).toEqual([
      component.getBlockHeight(a),
      component.getBlockHeight(b),
    ]);
    expect(el.querySelectorAll('.booking-block.is-displaced').length).toBe(0);
  });

  it('draws the overnight tail at 00:00 and the 08:00 booking at 08:00 (P1-2)', () => {
    const night = booking(1, '22:00', '02:00', { date: '2026-11-16', end_date: DAY });
    const morning = booking(2, '08:00', '09:00');
    const { component } = setup([night, morning]);
    const placed = component.placedGroups();
    expect(placed.map((p) => p.group.startKey)).toEqual(['00:00', '08:00']);
    expect(placed.map((p) => p.top)).toEqual([
      component.getBlockTop(night),
      component.getBlockTop(morning),
    ]);
    expect(placed.every((p) => !p.displaced)).toBeTrue();
  });
});
