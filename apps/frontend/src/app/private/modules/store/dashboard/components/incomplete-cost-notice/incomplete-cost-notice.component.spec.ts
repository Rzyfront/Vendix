import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { BANNER_DISMISS_KEY_PREFIX } from '../../../../../../shared/components/dismissible-banner/banner-dismiss.service';
import { DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX } from '../../../../../../shared/components/dismissible-banner/dismissible-banner.component';
import { phoneLayout } from '../../../../../../shared/testing/phone-layout';
import { buildIncompleteCostText } from '../../utils/profit-loss-cards.util';
import {
  INCOMPLETE_COST_BANNER_ID,
  INCOMPLETE_COST_TITLE,
  IncompleteCostNoticeComponent,
} from './incomplete-cost-notice.component';

/** Same text the store dashboard passes (≈150 characters). */
const TEXT = buildIncompleteCostText({
  cash: {
    cost_coverage: { units_without_cost: 37, units_total: 120, coverage_ratio: 0.69 },
  },
} as unknown as Parameters<typeof buildIncompleteCostText>[0]);

describe('IncompleteCostNoticeComponent (aviso del dashboard de tienda)', () => {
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
            selectedAppType: signal('STORE_ADMIN'),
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

  async function render() {
    const fixture = TestBed.createComponent(IncompleteCostNoticeComponent);
    fixture.componentRef.setInput('text', TEXT);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  it('título corto en reposo y el texto completo tras «Ver más», sin «No volver a mostrar»', async () => {
    expect(TEXT.length).toBeGreaterThan(120);
    const { fixture, el } = await render();
    const banner = el.querySelector('.dismissible-banner') as HTMLElement;
    expect(banner.classList).toContain('dismissible-banner--warning');
    expect(banner.getAttribute('role')).toBe('status');
    expect(el.querySelector('.dismissible-banner__title')?.textContent?.trim()).toBe(
      INCOMPLETE_COST_TITLE,
    );
    (el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner__detail')?.textContent?.trim()).toBe(TEXT);
    expect(el.querySelector('.dismissible-banner__forever')).toBeNull();
  });

  it('la X lo oculta solo por la sesión del navegador', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const key = `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:${INCOMPLETE_COST_BANNER_ID}`;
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
