import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { Booking } from '../../../interfaces/reservation.interface';
import type { ProviderScheduleBlock } from '../calendar-range.util';
import { CalendarDayViewComponent } from './calendar-day-view.component';

@Component({
  standalone: true,
  imports: [CalendarDayViewComponent],
  template: `
    <div class="calendar-content" style="height: 240px; overflow: auto">
      <app-calendar-day-view
        [bookings]="bookings()"
        [currentDate]="date()"
        [providerSchedules]="schedules()"
        [autoScroll]="autoScroll()"
      />
    </div>
  `,
})
class HostComponent {
  readonly date = signal(new Date(2026, 11, 8, 12, 0)); // martes 8 dic 2026
  readonly bookings = signal<Booking[]>([]);
  readonly schedules = signal<ProviderScheduleBlock[]>([]);
  readonly autoScroll = signal(true);
}

/** QUI-977 — Día: posición inicial (criterio 4), horario de profesionales (criterio 2) y asistente intacto. */
describe('CalendarDayViewComponent — QUI-977', () => {
  const businessHours = { tuesday: { open: '09:00', close: '18:00' } };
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
      host: root.querySelector<HTMLElement>('app-calendar-day-view')!,
      scroller: root.querySelector<HTMLElement>('.calendar-content')!,
      body: root.querySelector<HTMLElement>('.day-view-body')!,
      header: root.querySelector<HTMLElement>('.day-view-header')!,
      labels: () =>
        Array.from(root.querySelectorAll('.day-view-body .time-label')).map((el) => el.textContent?.trim()),
    };
  }

  afterEach(() => {
    jasmine.clock().uninstall();
    attached?.remove();
    attached = null;
  });

  /** La fecha («Hoy») sigue pegada arriba y la fila objetivo queda justo debajo. */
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

  it('hoy abre en la hora actual con la fecha visible arriba', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 8, 14, 47));
    const { scroller, body, header } = await setup();
    // Rango 09:00–18:00 (540 min); ahora 14:30 al paso → 330/540 del cuerpo.
    expect(scroller.scrollTop).toBeCloseTo((330 / 540) * body.offsetHeight, 0);
    expect(header.textContent).toContain('Hoy');
    expectHeaderVisibleAbove(scroller, header, body, 330 / 540);
  });

  it('otro día abre en la apertura y un profesional que empieza antes amplía la grilla', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 20, 14, 0));
    const { scroller, body, header, labels } = await setup({
      schedules: [{ day_of_week: 2, start_time: '06:00', end_time: '12:00', is_active: true }],
    });
    expect(labels()[0] ?? '').toMatch(/^0?6:00/);
    // Rango 06:00–18:00 (720 min); apertura 09:00 → 180/720 del cuerpo.
    expect(scroller.scrollTop).toBeCloseTo(0.25 * body.offsetHeight, 0);
    expectHeaderVisibleAbove(scroller, header, body, 0.25);
  });

  it('en la agenda el host no hace scroll propio', async () => {
    const { host } = await setup();
    expect(getComputedStyle(host).overflowY).toBe('visible');
  });

  it('en el asistente (sin autoScroll) el host conserva su scroll y no mueve el contenedor', async () => {
    const { host, scroller } = await setup({
      schedules: [{ day_of_week: 2, start_time: '06:00', end_time: '12:00', is_active: true }],
      autoScroll: false,
    });
    expect(getComputedStyle(host).overflowY).toBe('auto');
    expect(scroller.scrollTop).toBe(0);
  });
});
