import { TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { Booking } from '../../../interfaces/reservation.interface';
import { CalendarWeekViewComponent } from './calendar-week-view.component';

// QUI-971: a booking that starts inside a taller same-hour stack must not
// cover its rows or its "+N más" toggle.
const DAY = '2026-11-17';

const booking = (
  id: number,
  start: string,
  end: string,
  name = `Cliente ${id}`,
  extra: Partial<Record<'date' | 'end_date', string>> = {},
): Booking =>
  ({
    id,
    status: 'confirmed',
    date: DAY,
    ...extra,
    start_time: start,
    end_time: end,
    customer: { first_name: name, last_name: '' },
    provider: { display_name: `Pro ${id}` },
    product: { name: 'Corte' },
  }) as unknown as Booking;

function setup(bookings: Booking[]) {
  TestBed.configureTestingModule({
    providers: [{ provide: StoreSettingsFacade, useValue: { pos: () => null } }],
  });
  const fixture = TestBed.createComponent(CalendarWeekViewComponent);
  fixture.componentRef.setInput('bookingsByDate', { [DAY]: bookings });
  fixture.componentRef.setInput('currentDate', new Date(2026, 10, 17));
  fixture.componentRef.setInput('slotMinutes', 30);
  fixture.nativeElement.style.display = 'block';
  fixture.nativeElement.style.width = '1200px';
  document.body.appendChild(fixture.nativeElement);
  fixture.detectChanges();
  return { fixture, component: fixture.componentInstance, el: fixture.nativeElement as HTMLElement };
}

function rect(el: Element | null): DOMRect {
  expect(el).withContext('element should render').not.toBeNull();
  return (el as Element).getBoundingClientRect();
}

describe('CalendarWeekViewComponent (QUI-971 stack layout)', () => {
  afterEach(() => document.querySelectorAll('app-calendar-week-view').forEach((n) => n.remove()));

  it('keeps the "+N más" toggle and every row uncovered by a 10:30 booking (spec 1)', () => {
    const { el } = setup([
      booking(1, '10:00', '10:30'),
      booking(2, '10:00', '10:30'),
      booking(3, '10:00', '10:30'),
      booking(4, '10:00', '10:30'),
      booking(5, '10:00', '10:30'),
      booking(6, '10:30', '11:00', 'Tardío'),
    ]);
    const stack = el.querySelector('.booking-stack');
    const rows = el.querySelectorAll('.booking-stack .stack-row');
    const more = el.querySelector('.booking-stack .stack-more') as HTMLButtonElement;
    const late = el.querySelector('.booking-block');

    expect(rows.length).toBe(4);
    expect(more.textContent?.trim()).toBe('+1 más');
    const lateTop = rect(late).top;
    expect(lateTop).toBeGreaterThanOrEqual(rect(more).bottom);
    expect(lateTop).toBeGreaterThanOrEqual(rect(rows[3]).bottom);
    expect(rect(stack).bottom).toBeGreaterThanOrEqual(rect(more).bottom - 0.5);

    // Clickable: the toggle is the topmost element at its own center.
    more.scrollIntoView({ block: 'center' });
    const r = rect(more);
    expect(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)).toBe(more);
  });

  it('expands the stack and keeps all rows visible above the next booking (spec 3)', () => {
    const { el, fixture } = setup([
      booking(1, '10:00', '10:30'),
      booking(2, '10:00', '10:30'),
      booking(3, '10:00', '10:30'),
      booking(4, '10:00', '10:30'),
      booking(5, '10:00', '10:30'),
      booking(6, '10:30', '11:00', 'Tardío'),
    ]);
    (el.querySelector('.booking-stack .stack-more') as HTMLButtonElement).click();
    fixture.detectChanges();

    const rows = el.querySelectorAll('.booking-stack .stack-row');
    const toggle = el.querySelector('.booking-stack .stack-more');
    expect(rows.length).toBe(5);
    expect(toggle?.textContent?.trim()).toBe('Ver menos');
    expect(rect(el.querySelector('.booking-block')).top).toBeGreaterThanOrEqual(rect(toggle).bottom);
  });

  it('keeps time/duration geometry when nothing overlaps (spec 2)', () => {
    const { component, el } = setup([
      booking(1, '10:00', '10:30'),
      booking(2, '11:00', '12:00'),
    ]);
    const placed = component.placedGroupsByDate()[DAY];
    const [first, second] = [booking(1, '10:00', '10:30'), booking(2, '11:00', '12:00')];
    expect(placed.map((p) => p.top)).toEqual([
      component.getBlockTop(first, DAY),
      component.getBlockTop(second, DAY),
    ]);
    expect(placed.map((p) => p.height)).toEqual([
      component.getBlockHeight(first, DAY),
      component.getBlockHeight(second, DAY),
    ]);
    expect(el.querySelectorAll('.booking-block').length).toBe(2);
  });

  it('flags the pushed 10:30 booking with a "↓ 10:30" badge (P2-2)', () => {
    const { el } = setup([
      booking(1, '10:00', '10:30'),
      booking(2, '10:00', '10:30'),
      booking(3, '10:00', '10:30'),
      booking(4, '10:00', '10:30'),
      booking(5, '10:00', '10:30'),
      booking(6, '10:30', '11:00', 'Tardío'),
    ]);
    const late = el.querySelector('.booking-block') as HTMLElement;
    expect(late.classList).toContain('is-displaced');
    expect(late.querySelector('.displaced-badge')?.textContent?.trim()).toBe('10:30');
  });

  it('keeps B 10:00–10:30 at 10:00 next to A 09:00–13:00 (P1-1)', () => {
    const a = booking(1, '09:00', '13:00');
    const b = booking(2, '10:00', '10:30');
    const { component, el } = setup([a, b]);
    const placed = component.placedGroupsByDate()[DAY];
    expect(placed.map((p) => p.top)).toEqual([
      component.getBlockTop(a, DAY),
      component.getBlockTop(b, DAY),
    ]);
    expect(el.querySelectorAll('.booking-block.is-displaced').length).toBe(0);
  });

  it('keeps the day bookings inside the column next to a full-day multi-day segment (P1-2)', () => {
    const plan = booking(1, '15:00', '11:00', 'Tour', { date: '2026-11-16', end_date: '2026-11-18' });
    const cut = booking(2, '10:00', '10:30');
    const { component } = setup([cut, plan]);
    const placed = component.placedGroupsByDate()[DAY];
    expect(placed.map((p) => p.group.startKey)).toEqual(['00:00', '10:00']);
    expect(placed[1].top).toBe(component.getBlockTop(cut, DAY));
    for (const p of placed) {
      expect(p.displaced).toBeFalse();
      expect(p.top + p.height).toBeLessThanOrEqual(100 + 1e-9);
    }
  });

  it('keeps a 23:30 booking pushed by a 23:00 stack inside the column (P2-1)', () => {
    const { component, el } = setup([
      booking(1, '23:00', '23:30'),
      booking(2, '23:00', '23:30'),
      booking(3, '23:00', '23:30'),
      booking(4, '23:00', '23:30'),
      booking(5, '23:00', '23:30'),
      booking(6, '23:30', '23:59', 'Tardío'),
    ]);
    for (const p of component.placedGroupsByDate()[DAY]) {
      expect(p.top).toBeGreaterThanOrEqual(0);
      expect(p.top + p.height).toBeLessThanOrEqual(100 + 1e-9);
    }
    const column = rect(el.querySelector('.day-column'));
    expect(rect(el.querySelector('.booking-block')).bottom).toBeLessThanOrEqual(column.bottom + 0.5);
    expect(rect(el.querySelector('.booking-stack')).bottom).toBeLessThanOrEqual(column.bottom + 0.5);
  });
});
