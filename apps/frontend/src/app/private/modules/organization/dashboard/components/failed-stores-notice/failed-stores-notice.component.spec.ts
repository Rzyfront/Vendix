import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { BANNER_DISMISS_KEY_PREFIX } from '../../../../../../shared/components/dismissible-banner/banner-dismiss.service';
import { DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX } from '../../../../../../shared/components/dismissible-banner/dismissible-banner.component';
import { phoneLayout } from '../../../../../../shared/testing/phone-layout';
import {
  FAILED_STORES_BANNER_ID,
  FailedStoresNoticeComponent,
} from './failed-stores-notice.component';

const TEXT =
  'No se pudieron incluir en la Ganancia: Sucursal Centro Comercial Andino Bogotá, Tienda Principal Medellín El Poblado. La cifra corresponde al resto de tiendas.';

describe('FailedStoresNoticeComponent (aviso del dashboard de organización)', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: {
            userId: signal(7),
            userStore: signal({ id: 3 }),
            userOrganization: signal({ id: 1 }),
            selectedAppType: signal('ORG_ADMIN'),
          },
        },
      ],
    });
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.resetTestingModule();
  });

  async function render(count = 2) {
    const fixture = TestBed.createComponent(FailedStoresNoticeComponent);
    fixture.componentRef.setInput('count', count);
    fixture.componentRef.setInput('text', TEXT);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('título corto «Ganancia sin N tiendas», role="status" y nombres tras «Ver más»', async () => {
    const { fixture, el } = await render(2);
    const banner = el.querySelector('.dismissible-banner') as HTMLElement;
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.classList).toContain('dismissible-banner--warning');
    expect(el.querySelector('.dismissible-banner__title')?.textContent?.trim()).toBe(
      'Ganancia sin 2 tiendas',
    );
    (el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner__detail')?.textContent?.trim()).toBe(TEXT);
    expect(el.querySelector('.dismissible-banner__forever')).toBeNull();
  });

  it('con 1 tienda dice «Ganancia sin 1 tienda»', async () => {
    const { el } = await render(1);
    expect(el.querySelector('.dismissible-banner__title')?.textContent?.trim()).toBe(
      'Ganancia sin 1 tienda',
    );
  });

  it('la X lo oculta solo por la sesión, con la clave de la organización', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const key = `${BANNER_DISMISS_KEY_PREFIX}:7:org-1:${FAILED_STORES_BANNER_ID}`;
    expect(JSON.parse(sessionStorage.getItem(key)!).type).toBe('snoozed');
    expect(localStorage.getItem(key)).toBeNull();
  });

  for (const width of [320, 360]) {
    it(`en un celular de ${width} px mide <= 60 px con la X y «Ver más» enteros`, async () => {
      const { el } = await render();
      const result = await phoneLayout(el.querySelector('.dismissible-banner') as HTMLElement, {
        root: '.dismissible-banner',
        controls: ['.dismissible-banner__close', '.dismissible-banner__toggle'],
        width,
      });
      expect(result.viewportWidth).toBe(width);
      expect(result.height).toBeGreaterThan(0);
      expect(result.height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
      expect(result.clipped).toEqual([]);
    });
  }
});
