import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import type { ProviderScheduleBlock } from '../calendar-range.util';
import { CalendarWeekViewComponent } from './calendar-week-view.component';

@Component({
  standalone: true,
  imports: [CalendarWeekViewComponent],
  template: `
    <div class="scroller" style="height: 240px; overflow: auto">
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
    document.body.appendChild(fixture.nativeElement);
    fixture.detectChanges();
    await fixture.whenStable();
    const root = fixture.nativeElement as HTMLElement;
    return {
      fixture,
      scroller: root.querySelector<HTMLElement>('.scroller')!,
      body: root.querySelector<HTMLElement>('.week-body')!,
      header: root.querySelector<HTMLElement>('.week-header')!,
      labels: () =>
        Array.from(root.querySelectorAll('.week-body .time-label')).map((el) => el.textContent?.trim()),
    };
  }

  afterEach(() => jasmine.clock().uninstall());

  it('un profesional que empieza antes que la tienda amplía la grilla', async () => {
    const { labels } = await setup({
      schedules: [{ day_of_week: 1, start_time: '06:00', end_time: '12:00', is_active: true }],
    });
    const first = labels()[0] ?? '';
    expect(first).toMatch(/^0?6:00/);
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
  });

  it('la semana actual abre en la hora actual cuando está dentro del rango', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 8, 14, 47)); // martes de la semana visible
    const { scroller, body, header } = await setup();
    // Rango 09:00–18:00 (540 min); ahora 14:30 al paso → 330/540 del cuerpo.
    const expected = header.offsetHeight + (330 / 540) * body.offsetHeight - header.offsetHeight;
    expect(scroller.scrollTop).toBeCloseTo(expected, 0);
  });

  it('sin autoScroll (asistente de reserva) no mueve el scroll', async () => {
    const { scroller } = await setup({
      schedules: [{ day_of_week: 1, start_time: '06:00', end_time: '12:00', is_active: true }],
      autoScroll: false,
    });
    expect(scroller.scrollTop).toBe(0);
  });
});
