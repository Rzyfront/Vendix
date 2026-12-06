import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { Booking } from '../../../interfaces/reservation.interface';
import type { ProviderScheduleBlock } from '../calendar-range.util';
import { CalendarWeekViewComponent } from './calendar-week-view.component';

@Component({
  standalone: true,
  imports: [CalendarWeekViewComponent],
  template: `
    <div class="calendar-content" style="height: 240px; overflow: auto">
      <app-calendar-week-view
        [bookingsByDate]="{}"
        [currentDate]="date()"
        [providerSchedules]="schedules()"
        [autoScroll]="autoScroll()"
      />
    </div>
  `,
})
class HostComponent {
  readonly date = signal(new Date(2026, 11, 8, 12, 0)); // semana lun 7 – dom 13 dic 2026
  readonly schedules = signal<ProviderScheduleBlock[]>([]);
  readonly autoScroll = signal(true);
}

/** QUI-977 — Semana: rango por horario de profesionales (criterio 2) y posición inicial (criterio 4). */
describe('CalendarWeekViewComponent — QUI-977', () => {
  const businessHours = {
    monday: { open: '09:00', close: '18:00' },
    tuesday: { open: '09:00', close: '18:00' },
  };

  let attached: HTMLElement | null = null;

  async function setup(options: { schedules?: ProviderScheduleBlock[]; autoScroll?: boolean } = {}) {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [
        {
          provide: StoreSettingsFacade,
          useValue: { pos: signal({ business_hours: businessHours }) },
        },
      ],
    });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.schedules.set(options.schedules ?? []);
    fixture.componentInstance.autoScroll.set(options.autoScroll ?? true);
    attached = fixture.nativeElement as HTMLElement;
    document.body.appendChild(attached);
    fixture.detectChanges();
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    return {
      fixture,
      scroller: root.querySelector<HTMLElement>('.calendar-content')!,
      body: root.querySelector<HTMLElement>('.week-body')!,
      header: root.querySelector<HTMLElement>('.week-header')!,
      labels: () =>
        Array.from(root.querySelectorAll('.week-body .time-label')).map((el) => el.textContent?.trim()),
    };
  }

  afterEach(() => {
    jasmine.clock().uninstall();
    attached?.remove();
    attached = null;
  });

  /** El encabezado de días sigue pegado arriba y la fila objetivo queda justo debajo. */
  function expectHeaderVisibleAbove(
    scroller: HTMLElement,
    header: HTMLElement,
    body: HTMLElement,
    fraction: number,
  ): void {
    expect(header.getBoundingClientRect().top).toBeCloseTo(scroller.getBoundingClientRect().top, 0);
    const targetRowTop = body.getBoundingClientRect().top + fraction * body.offsetHeight;
    expect(targetRowTop).toBeCloseTo(header.getBoundingClientRect().bottom, 0);
  }

  it('un profesional que empieza antes que la tienda amplía la grilla', async () => {
    const { labels } = await setup({
      schedules: [{ day_of_week: 1, start_time: '06:00', end_time: '12:00', is_active: true }],
    });
    const first = labels()[0] ?? '';
    expect(first).toMatch(/^0?6:00/);
  });

  it('un turno que cruza medianoche amplía la grilla hasta las 24:00 y su cola desde las 00:00', async () => {
    const { labels } = await setup({
      schedules: [{ day_of_week: 1, start_time: '20:00', end_time: '02:00', is_active: true }],
    });
    const all = labels();
    expect(all[0]).toBe('12:00 AM'); // cola del lunes en el martes
    expect(all).toContain('11:30 PM');
    expect(all[all.length - 1]).toBe('12:00 AM'); // fin del día, no «12:00 PM»
  });

  it('una semana que no es la actual abre en la apertura de la tienda', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 20, 14, 0)); // otra semana
    const { scroller, body, header } = await setup({
      schedules: [{ day_of_week: 1, start_time: '06:00', end_time: '12:00', is_active: true }],
    });
    // Rango 06:00–18:00 (720 min); apertura 09:00 → 180/720 del cuerpo.
    const expected = header.offsetHeight + 0.25 * body.offsetHeight - header.offsetHeight;
    expect(scroller.scrollTop).toBeCloseTo(expected, 0);
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expectHeaderVisibleAbove(scroller, header, body, 0.25);
  });

  it('la semana actual abre en la hora actual cuando está dentro del rango', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 8, 14, 47)); // martes de la semana visible
    const { scroller, body, header } = await setup();
    // Rango 09:00–18:00 (540 min); ahora 14:30 al paso → 330/540 del cuerpo.
    const expected = header.offsetHeight + (330 / 540) * body.offsetHeight - header.offsetHeight;
    expect(scroller.scrollTop).toBeCloseTo(expected, 0);
    // P1-1: las fechas de las columnas («Lun 7 … Dom 13») siguen a la vista.
    expectHeaderVisibleAbove(scroller, header, body, 330 / 540);
  });

  it('sin autoScroll (asistente de reserva) no mueve el scroll', async () => {
    const { scroller } = await setup({
      schedules: [{ day_of_week: 1, start_time: '06:00', end_time: '12:00', is_active: true }],
      autoScroll: false,
    });
    expect(scroller.scrollTop).toBe(0);
  });
});

/**
 * QUI-971 ronda 4 — regla del 3-dic: en el calendario todo se ve; cada cita a
 * su hora real y la más corta encima de la más larga, desplazada a la derecha.
 * Se comprueba como lo vive el recepcionista: cada cita tiene un punto donde
 * es lo que está encima, y al hacer clic ahí se abre esa cita.
 */
describe('CalendarWeekViewComponent — QUI-971 r4 (nada queda tapado)', () => {
  const MON = '2026-11-16';
  const TUE = '2026-11-17';
  const WED = '2026-11-18';

  const booking = (
    id: number,
    name: string,
    start: string,
    end: string,
    extra: Partial<Record<'date' | 'end_date', string>> = {},
  ): Booking =>
    ({
      id,
      status: 'confirmed',
      date: TUE,
      ...extra,
      start_time: start,
      end_time: end,
      customer: { first_name: name, last_name: 'Prueba' },
      provider: { display_name: `Pro ${id}` },
      product: { name: 'Corte' },
    }) as unknown as Booking;

  let attached: HTMLElement | null = null;

  function setup(bookingsByDate: Record<string, Booking[]>) {
    TestBed.configureTestingModule({
      providers: [{ provide: StoreSettingsFacade, useValue: { pos: () => null } }],
    });
    const fixture = TestBed.createComponent(CalendarWeekViewComponent);
    fixture.componentRef.setInput('bookingsByDate', bookingsByDate);
    fixture.componentRef.setInput('currentDate', new Date(2026, 10, 17));
    fixture.componentRef.setInput('slotMinutes', 30);
    const clicked: number[] = [];
    fixture.componentInstance.bookingClicked.subscribe((b) => clicked.push(b.id));
    attached = fixture.nativeElement as HTMLElement;
    attached.style.display = 'block';
    attached.style.width = '1200px';
    document.body.appendChild(attached);
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, el: attached, clicked };
  }

  afterEach(() => {
    attached?.remove();
    attached = null;
  });

  /** Day column of the week (Monday = 0). */
  const column = (root: HTMLElement, index: number) =>
    root.querySelectorAll<HTMLElement>('.week-body .day-column')[index];

  /** The box of a booking (single block or stack row), found by its hover text. */
  function boxOf(root: HTMLElement, name: string): HTMLElement {
    const box = Array.from(root.querySelectorAll<HTMLElement>('.booking-block, .stack-row')).find((e) =>
      (e.getAttribute('title') ?? '').includes(name),
    );
    expect(box).withContext(`${name} se dibuja`).toBeDefined();
    return box!;
  }

  /** A point of `el` where it is the topmost element, i.e. what a click hits. */
  function clickablePoint(el: HTMLElement): { x: number; y: number } | null {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const x1 = Math.max(r.left, 0);
    const x2 = Math.min(r.right, window.innerWidth);
    const y1 = Math.max(r.top, 0);
    const y2 = Math.min(r.bottom, window.innerHeight);
    const steps = 24;
    for (let j = 0; j < steps; j++) {
      for (let i = 0; i < steps; i++) {
        const x = x1 + ((x2 - x1) * (i + 0.5)) / steps;
        const y = y1 + ((y2 - y1) * (j + 0.5)) / steps;
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === el || el.contains(hit))) return { x, y };
      }
    }
    return null;
  }

  /** Clicks each booking where it is visible and checks that it opens. */
  function expectEveryBookingClickable(root: HTMLElement, clicked: number[], bookings: Booking[]): void {
    for (const b of bookings) {
      const name = b.customer!.first_name;
      const point = clickablePoint(boxOf(root, name));
      expect(point).withContext(`${name} queda visible en algún punto`).not.toBeNull();
      if (!point) continue;
      (document.elementFromPoint(point.x, point.y) as HTMLElement).click();
      expect(clicked[clicked.length - 1]).withContext(`clic sobre ${name}`).toBe(b.id);
    }
  }

  it('P1: 3 a las 9:00, una a las 9:15 y otra a las 9:30 — cada una a su hora y todas clicables', () => {
    const bookings = [
      booking(1, 'Ana', '09:00', '10:00'),
      booking(2, 'Beto', '09:00', '10:00'),
      booking(3, 'Caro', '09:00', '10:00'),
      booking(4, 'Dani', '09:15', '10:15'),
      booking(5, 'Eva', '09:30', '10:30'),
    ];
    const { el, component, clicked } = setup({ [TUE]: bookings });

    expect(el.querySelectorAll('.booking-stack .stack-row').length).toBe(3);
    const dani = boxOf(el, 'Dani');
    const eva = boxOf(el, 'Eva');
    // The browser serializes inline % values to ~6 significant digits.
    expect(parseFloat(dani.style.top)).toBeCloseTo(component.getBlockTop(bookings[3], TUE), 3);
    expect(parseFloat(eva.style.top)).toBeCloseTo(component.getBlockTop(bookings[4], TUE), 3);
    expect(dani.style.top).not.toBe(eva.style.top);
    expectEveryBookingClickable(el, clicked, bookings);
  });

  it('QUI-1151: la reserva de una orden cancelada se ve tachada con «Orden cancelada»; la de una orden activa no cambia', () => {
    const cancelled = {
      ...booking(1, 'Ana', '09:00', '10:00'),
      order: { id: 10, order_number: 'ORD-10', state: 'cancelled' },
    } as Booking;
    const active = {
      ...booking(2, 'Beto', '11:00', '12:00'),
      order: { id: 11, order_number: 'ORD-11', state: 'processing' },
    } as Booking;
    // No order at all: the reference look (the fixture week is in the past, so
    // both may carry «VENCIDA» — what matters is that they read the same).
    const noOrder = booking(3, 'Caro', '14:00', '15:00');
    const { el, clicked } = setup({ [TUE]: [cancelled, active, noOrder] });

    const ana = boxOf(el, 'Ana');
    expect(ana.classList).toContain('order-cancelled');
    expect(ana.getAttribute('title')).toMatch(/^Orden cancelada · /);
    expect(ana.querySelector('.booking-expired-badge')?.textContent?.trim()).toBe('Orden cancelada');
    expect(getComputedStyle(ana.querySelector<HTMLElement>('.booking-customer')!).textDecorationLine).toBe('line-through');

    const beto = boxOf(el, 'Beto');
    expect(beto.classList).not.toContain('order-cancelled');
    expect(beto.getAttribute('title')).not.toContain('Orden cancelada');
    const badge = (box: HTMLElement) => box.querySelector('.booking-expired-badge')?.textContent?.trim() ?? null;
    expect(badge(beto)).not.toBe('Orden cancelada');
    expect(badge(beto)).toBe(badge(boxOf(el, 'Caro')));
    expectEveryBookingClickable(el, clicked, [cancelled, active, noOrder]);
  });

  it('el «+N más» y todas las filas siguen clicables con una cita a las 10:30, también al expandir', () => {
    const stacked = [1, 2, 3, 4, 5].map((id) => booking(id, `Fila${id}`, '10:00', '10:30'));
    const late = booking(6, 'Tardio', '10:30', '11:00');
    const { el, fixture, clicked } = setup({ [TUE]: [...stacked, late] });

    const more = el.querySelector<HTMLButtonElement>('.booking-stack .stack-more')!;
    expect(more.textContent?.trim()).toBe('+1 más');
    expect(clickablePoint(more)).withContext('el «+1 más» se puede pulsar').not.toBeNull();
    expectEveryBookingClickable(el, clicked, [...stacked.slice(0, 4), late]);

    more.click();
    fixture.detectChanges();
    expect(el.querySelectorAll('.booking-stack .stack-row').length).toBe(5);
    expect(el.querySelector('.booking-stack .stack-more')?.textContent?.trim()).toBe('Ver menos');
    expectEveryBookingClickable(el, clicked, [...stacked, late]);
  });

  it('una reserva de 2 días queda debajo y las cortas encima, todas clicables', () => {
    const long = booking(1, 'Lara', '10:00', '10:00', { date: MON, end_date: WED });
    const shorts = [booking(2, 'Mia', '09:00', '10:00'), booking(3, 'Noe', '15:00', '15:30')];
    const { el, clicked } = setup({ [MON]: [long], [TUE]: [long, ...shorts], [WED]: [long] });

    const tuesday = column(el, 1);
    const longBox = Array.from(tuesday.querySelectorAll<HTMLElement>('.booking-block')).find((e) =>
      e.title.includes('Lara'),
    )!;
    expect(parseFloat(longBox.style.top)).toBe(0);
    expect(parseFloat(longBox.style.height)).toBe(100);
    for (const s of shorts) {
      const box = boxOf(el, s.customer!.first_name);
      expect(Number(box.style.zIndex)).toBeGreaterThan(Number(longBox.style.zIndex));
    }
    const point = clickablePoint(longBox);
    expect(point).withContext('la reserva larga se ve el martes').not.toBeNull();
    expectEveryBookingClickable(tuesday, clicked, shorts);
    // También se ve el lunes (desde las 10:00) y el miércoles (hasta las 10:00).
    expect(column(el, 0).querySelectorAll('.booking-block').length).toBe(1);
    expect(column(el, 2).querySelectorAll('.booking-block').length).toBe(1);
  });

  it('nocturna que cruza la medianoche: el miércoles se ve con una cita corta encima', () => {
    const overnight = booking(1, 'Olga', '22:00', '02:00', { date: TUE, end_date: WED });
    const short = booking(2, 'Pia', '01:00', '01:30', { date: WED });
    const { el, clicked } = setup({ [TUE]: [overnight], [WED]: [overnight, short] });

    const wednesday = column(el, 2);
    const olga = Array.from(wednesday.querySelectorAll<HTMLElement>('.booking-block')).find((e) =>
      e.title.includes('Olga'),
    )!;
    const pia = boxOf(wednesday, 'Pia');
    expect(parseFloat(olga.style.top)).toBe(0);
    expect(Number(pia.style.zIndex)).toBeGreaterThan(Number(olga.style.zIndex));
    expect(clickablePoint(olga)).withContext('el tramo de madrugada se ve').not.toBeNull();
    expectEveryBookingClickable(wednesday, clicked, [short]);
  });

  // QUI-971 r5 P1-1: en la última franja nada se esconde en un scroll interno.
  for (const count of [4, 5]) {
    it(`última franja con ${count} citas: todas las filas${count > 4 ? ' y el «+1 más»' : ''} se ven y se pulsan`, () => {
      const late = Array.from({ length: count }, (_, i) => booking(i + 1, `Tarde${i + 1}`, '19:30', '20:00'));
      const { el, clicked } = setup({ [TUE]: late });

      const stack = el.querySelector<HTMLElement>('.booking-stack')!;
      expect(stack.scrollHeight).withContext('sin scroll interno').toBeLessThanOrEqual(stack.clientHeight + 1);
      const body = el.querySelector<HTMLElement>('.week-body')!;
      const rows = Array.from(stack.querySelectorAll<HTMLElement>('.stack-row'));
      expect(rows.length).toBe(4);
      const toggle = stack.querySelector<HTMLElement>('.stack-more');
      if (count > 4) expect(toggle?.textContent?.trim()).toBe('+1 más');
      else expect(toggle).toBeNull();
      for (const box of [...rows, ...(toggle ? [toggle] : [])]) {
        // Dentro de la grilla (que crece) y entero a la vista.
        expect(box.getBoundingClientRect().bottom).toBeLessThanOrEqual(body.getBoundingClientRect().bottom + 0.5);
        expect(clickablePoint(box)).withContext(box.textContent ?? '').not.toBeNull();
      }
      expectEveryBookingClickable(el, clicked, late.slice(0, 4));
    });
  }

  it('P2-1: la zona vacía de un apilado deja pasar el clic a la reserva de 2 días que tiene debajo', () => {
    const long = booking(1, 'Lara', '10:00', '10:00', { date: '2026-11-16', end_date: '2026-11-18' });
    const pair = [booking(2, 'Mia', '09:00', '10:00'), booking(3, 'Noe', '09:00', '10:00')];
    const { el, clicked } = setup({ [MON]: [long], [TUE]: [long, ...pair], [WED]: [long] });

    const stack = column(el, 1).querySelector<HTMLElement>('.booking-stack')!;
    stack.scrollIntoView({ block: 'center' });
    const lastRow = Array.from(stack.querySelectorAll<HTMLElement>('.stack-row')).pop()!;
    const r = stack.getBoundingClientRect();
    // A la derecha y por debajo de las filas, dentro de la casilla: ahí se ve Lara.
    const x = r.left + r.width * 0.8;
    const y = (lastRow.getBoundingClientRect().bottom + r.bottom) / 2;
    expect(y).toBeLessThan(r.bottom);
    const hit = document.elementFromPoint(x, y) as HTMLElement;
    expect(hit.closest('.booking-block')?.getAttribute('title') ?? '').toContain('Lara');
    hit.click();
    expect(clicked[clicked.length - 1]).toBe(1);
    expectEveryBookingClickable(el, clicked, pair);
  });
});
