import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ReservationsService } from '../../../services/reservations.service';
import type { ProviderSchedule, ServiceProvider } from '../../../interfaces/reservation.interface';
import { CalendarContainerComponent } from './calendar-container.component';

/** QUI-977 criterio 2 — el calendario conoce el horario propio de los profesionales. */
describe('CalendarContainerComponent — horarios de profesionales (QUI-977)', () => {
  const block = (provider_id: number, start_time: string, end_time: string): ProviderSchedule => ({
    id: provider_id * 10,
    provider_id,
    day_of_week: 1,
    start_time,
    end_time,
    is_active: true,
  });

  function setup(
    providers: Partial<ServiceProvider>[],
    failFor: number[] = [],
    beforeFirstRender?: (host: HTMLElement) => void,
  ) {
    const service = {
      getCalendar: jasmine.createSpy('getCalendar').and.returnValue(of({})),
      getAvailability: jasmine.createSpy('getAvailability').and.returnValue(of([])),
      getBookableServices: jasmine.createSpy('getBookableServices').and.returnValue(of([])),
      getProviders: jasmine.createSpy('getProviders').and.returnValue(of(providers)),
      getProviderSchedule: jasmine
        .createSpy('getProviderSchedule')
        .and.callFake((id: number) =>
          failFor.includes(id) ? throwError(() => new Error('boom')) : of([block(id, '06:00', '12:00')]),
        ),
    };
    TestBed.configureTestingModule({
      imports: [CalendarContainerComponent],
      providers: [
        { provide: ReservationsService, useValue: service },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
        { provide: StoreSettingsFacade, useValue: { pos: signal(null) } },
      ],
    });
    const fixture = TestBed.createComponent(CalendarContainerComponent);
    beforeFirstRender?.(fixture.nativeElement as HTMLElement);
    fixture.detectChanges();
    return { fixture, component: fixture.componentInstance, service };
  }

  it('carga solo el horario propio de profesionales activos que no usan el horario de la tienda', () => {
    const { component, service } = setup([
      { id: 1, is_active: true, uses_store_hours: false },
      { id: 2, is_active: true, uses_store_hours: true },
      { id: 3, is_active: false, uses_store_hours: false },
      { id: 4, is_active: true }, // API antigua: sin el campo = horario de la tienda
    ]);
    expect(service.getProviderSchedule.calls.allArgs()).toEqual([[1]]);
    expect(component.providerSchedules()).toEqual([block(1, '06:00', '12:00')]);
  });

  it('si falla el horario de un profesional, conserva el de los demás', () => {
    const { component } = setup(
      [
        { id: 1, is_active: true, uses_store_hours: false },
        { id: 5, is_active: true, uses_store_hours: false },
      ],
      [5],
    );
    expect(component.providerSchedules()).toEqual([block(1, '06:00', '12:00')]);
  });

  it('pasa los horarios a la vista semana y la grilla se amplía', () => {
    const { fixture } = setup([{ id: 1, is_active: true, uses_store_hours: false }]);
    fixture.componentInstance.currentDate.set(new Date(2026, 11, 8, 12, 0));
    fixture.detectChanges();
    const first = (fixture.nativeElement as HTMLElement)
      .querySelector('.week-body .time-label')
      ?.textContent?.trim();
    expect(first).toMatch(/^0?6:00/);
  });

  /** QUI-977 P1-1 · N-1 — un solo contenedor de scroll (`.calendar-content`). */
  describe('scroll de la agenda', () => {
    let wrapper: HTMLElement | null = null;

    afterEach(() => {
      jasmine.clock().uninstall();
      wrapper?.remove();
      wrapper = null;
    });

    /** Martes 8-dic-2026 14:47; `page` imita la columna de la página (min-width auto). */
    async function renderWeek(page: { width?: string; contentHeight?: string } = {}) {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date(2026, 11, 8, 14, 47));
      // Antes del primer render: mover un nodo en el DOM reinicia su scroll.
      const ctx = setup([{ id: 1, is_active: true, uses_store_hours: false }], [], (host) => {
        wrapper = document.createElement('div');
        wrapper.style.cssText = `display:grid;grid-template-columns:minmax(0,1fr);overflow:auto;width:${page.width ?? '900px'};`;
        host.before(wrapper);
        wrapper.append(host);
      });
      const host = ctx.fixture.nativeElement as HTMLElement;
      const content = host.querySelector<HTMLElement>('.calendar-content')!;
      // Alto fijo (55dvh depende del iframe de Karma); un `currentDate` nuevo
      // de la misma semana vuelve a correr el efecto con el alto definitivo.
      content.style.minHeight = '0';
      content.style.maxHeight = page.contentHeight ?? '240px';
      ctx.component.currentDate.set(new Date(2026, 11, 8, 14, 47));
      ctx.fixture.detectChanges();
      await ctx.fixture.whenStable();
      return { ...ctx, host, content };
    }

    it('tras el scroll inicial, el encabezado de días sigue visible arriba', async () => {
      const { host, content } = await renderWeek();
      expect(content.scrollTop).toBeGreaterThan(0);
      const header = host.querySelector<HTMLElement>('.week-header')!;
      expect(header.getBoundingClientRect().top).toBeCloseTo(content.getBoundingClientRect().top, 0);
    });

    it('al pasar a Mes, la grilla abre arriba', async () => {
      const { fixture, component, content } = await renderWeek({ contentHeight: '120px' });
      expect(content.scrollTop).toBeGreaterThan(0);
      component.onViewModeChange('month');
      fixture.detectChanges();
      await fixture.whenStable();
      expect(content.scrollHeight).toBeGreaterThan(content.clientHeight); // el mes desborda
      expect(content.scrollTop).toBe(0);
    });

    it('en móvil (390 px) la semana se desplaza dentro del calendario sin desbordar la página', async () => {
      const { content } = await renderWeek({ width: '390px' });
      // `.week-view` pide 700 px por debajo de 1024 px de viewport (d94427939).
      if (window.innerWidth < 1024) expect(content.scrollWidth).toBeGreaterThan(content.clientWidth);
      expect(wrapper!.scrollWidth).toBeLessThanOrEqual(wrapper!.clientWidth);
    });
  });
});
