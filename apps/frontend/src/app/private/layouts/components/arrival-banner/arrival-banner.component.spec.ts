import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { provideRouter } from '@angular/router';

import { NotificationsFacade, AppNotification } from '../../../../core/store/notifications';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { phoneLayout } from '../../../../shared/testing/phone-layout';
import { ArrivalBannerComponent } from './arrival-banner.component';

const LONG_NAME = 'María Fernanda de los Ángeles Rodríguez Villalobos';
const LONG_SERVICE = 'Corte, lavado, tinte completo y tratamiento de keratina premium';

function arrival(id: number, name = LONG_NAME): AppNotification {
  return {
    id,
    type: 'booking_arrival',
    title: 'Cliente llegó',
    body: '',
    is_read: false,
    created_at: '2026-12-02T10:00:00Z',
    data: {
      customer_name: name,
      service_name: LONG_SERVICE,
      booking_number: 'RSV-2026-000123456',
      booking_id: id,
    },
  };
}

describe('ArrivalBannerComponent', () => {
  const notifications = signal<AppNotification[]>([]);
  const markRead = jasmine.createSpy('markRead');

  beforeEach(() => {
    markRead.calls.reset();
    notifications.set([]);
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: NotificationsFacade, useValue: { notifications, markRead } },
        { provide: ToastService, useValue: { show: jasmine.createSpy('show') } },
      ],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  async function render(list: AppNotification[]) {
    notifications.set(list);
    const fixture = TestBed.createComponent(ArrivalBannerComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  const cases: Array<{ label: string; list: () => AppNotification[] }> = [
    { label: '1 llegada con textos largos', list: () => [arrival(1)] },
    {
      label: '3 llegadas con nombres largos',
      list: () => [arrival(1), arrival(2, 'Juan Sebastián Montenegro'), arrival(3)],
    },
  ];

  for (const { label, list } of cases) {
    for (const rootFontSize of [undefined, '20px']) {
      it(`${label}: en un celular de 360 px mide <= 60 px y sus botones quedan enteros (fuente ${rootFontSize ?? 'por defecto'})`, async () => {
        const { el } = await render(list());
        const banner = el.querySelector('.arrival-banner') as HTMLElement;
        const { viewportWidth, height, clipped } = await phoneLayout(banner, {
          root: '.arrival-banner',
          controls: ['.arrival-banner__btn--primary', '.arrival-banner__btn--ghost'],
          rootFontSize,
        });
        expect(viewportWidth).toBe(360);
        expect(height).toBeGreaterThan(0);
        expect(height).toBeLessThanOrEqual(60);
        expect(clipped).toEqual([]);
      });
    }
  }

  for (const width of [240, 260]) {
    for (const { label, list } of cases) {
      it(`${label}: a ${width} px la X queda entera dentro y el aviso mide <= 60 px`, async () => {
        const { el } = await render(list());
        const banner = el.querySelector('.arrival-banner') as HTMLElement;
        const { viewportWidth, height, clipped } = await phoneLayout(banner, {
          root: '.arrival-banner',
          controls: ['.arrival-banner__btn--ghost', '.arrival-banner__btn--primary'],
          width,
        });
        expect(viewportWidth).toBe(width);
        expect(height).toBeLessThanOrEqual(60);
        expect(clipped).toEqual([]);
      });
    }
  }

  it('con 2+ llegadas el botón principal dice «Ver N» en celular y conserva el texto completo accesible', async () => {
    const { el } = await render([arrival(1), arrival(2), arrival(3)]);
    const primary = el.querySelector('.arrival-banner__btn--primary') as HTMLButtonElement;
    expect(primary.getAttribute('aria-label')).toBe('Ver 3 en sala de espera');
    expect(primary.querySelector('.arrival-banner__label--short')?.textContent?.trim()).toBe('Ver 3');
  });

  it('con 1 llegada la X la marca como leída', async () => {
    const { el } = await render([arrival(1)]);
    (el.querySelector('.arrival-banner__btn--ghost') as HTMLButtonElement).click();
    expect(markRead).toHaveBeenCalledWith(1);
  });

  it('con 2+ llegadas la X oculta el aviso sin marcar nada y vuelve con una llegada nueva', async () => {
    const { fixture, el } = await render([arrival(1), arrival(2)]);
    const close = el.querySelector('.arrival-banner__btn--ghost') as HTMLButtonElement;
    expect(close.getAttribute('aria-label')).toBe('Ocultar aviso de llegadas');
    close.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.arrival-banner')).toBeNull();
    expect(markRead).not.toHaveBeenCalled();

    notifications.set([arrival(1), arrival(2), arrival(3)]);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('.arrival-banner')).not.toBeNull();
  });
});
