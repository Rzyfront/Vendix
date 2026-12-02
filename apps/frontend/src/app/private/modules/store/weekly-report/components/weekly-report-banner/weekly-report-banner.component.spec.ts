import { TestBed } from '@angular/core/testing';
import { computed, provideZonelessChangeDetection, signal } from '@angular/core';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  BANNER_DISMISS_KEY_PREFIX,
  BannerDismissService,
} from '../../../../../../shared/components/dismissible-banner/banner-dismiss.service';
import { DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX } from '../../../../../../shared/components/dismissible-banner/dismissible-banner.component';
import { phoneLayout } from '../../../../../../shared/testing/phone-layout';
import { WeeklyReportService } from '../../services/weekly-report.service';
import { WeeklyReportSnapshot } from '../../interfaces/weekly-report.interface';
import {
  LEGACY_WEEKLY_DISMISS_PREFIX,
  WEEKLY_REPORT_BANNER_ID,
  WeeklyReportBannerComponent,
} from './weekly-report-banner.component';

const WEEK = '2026-11-23';

function report(overrides: Partial<WeeklyReportSnapshot> = {}): WeeklyReportSnapshot {
  return {
    id: 1,
    store_id: 3,
    week_start_date: WEEK,
    week_end_date: '2026-11-29',
    tier: 'ABOVE',
    viewed_at: null,
    generated_at: '2026-11-30T05:00:00Z',
    rolling_avg: null,
    slides: [],
    tips: [],
    metrics: {},
    ...overrides,
  } as unknown as WeeklyReportSnapshot;
}

describe('WeeklyReportBannerComponent', () => {
  const userId = signal<number | null>(7);
  const latest = signal<WeeklyReportSnapshot | null>(report());
  const serviceStub = {
    latestReport: latest,
    loading: signal(false),
    hasUnviewedReport: computed(() => !!latest() && !latest()!.viewed_at),
    hasReport: computed(() => latest() !== null),
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    userId.set(7);
    latest.set(report());
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: WeeklyReportService, useValue: serviceStub },
        {
          provide: AuthFacade,
          useValue: {
            userId,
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
    const fixture = TestBed.createComponent(WeeklyReportBannerComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) {
    fixture.detectChanges();
    await fixture.whenStable();
  }

  it('uses the shared banner with a visible X (40px, aria-label) and opens the report from the title', async () => {
    const { fixture, el } = await render();
    const opened: WeeklyReportSnapshot[] = [];
    fixture.componentInstance.openTakeover.subscribe((r) => opened.push(r));

    const close = el.querySelector('.dismissible-banner__close') as HTMLButtonElement;
    expect(close).not.toBeNull();
    expect(close.getAttribute('aria-label')).toBe('Cerrar resumen semanal');
    expect(close.getBoundingClientRect().height).toBeGreaterThanOrEqual(40);

    (el.querySelector('.dismissible-banner__text--action') as HTMLButtonElement).click();
    expect(opened.length).toBe(1);
    expect(opened[0].week_start_date).toBe(WEEK);
  });

  it('X snoozes it for the session under a key with user and store', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    await settle(fixture);
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const key = `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:${WEEKLY_REPORT_BANNER_ID}`;
    expect(TestBed.inject(BannerDismissService).storageKey(WEEKLY_REPORT_BANNER_ID)).toBe(key);
    const raw = JSON.parse(sessionStorage.getItem(key)!);
    expect(raw.type).toBe('snoozed');
    expect(raw.version).toBe(WEEK);
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('"No volver a mostrar" hides it for good (this week) and the old week key is gone', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement).click();
    await settle(fixture);
    expect(el.querySelector('.wr-banner__cta')).not.toBeNull();
    (el.querySelector('.dismissible-banner__forever') as HTMLButtonElement).click();
    await settle(fixture);
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const key = `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:${WEEKLY_REPORT_BANNER_ID}`;
    expect(JSON.parse(localStorage.getItem(key)!).type).toBe('forever');
    expect(
      Object.keys(localStorage).some((k) => k.startsWith('vendix:weekly-report:dismissed')),
    ).toBeFalse();

    // A new closed week is new content: it shows again.
    latest.set(report({ id: 2, week_start_date: '2026-11-30' }));
    await settle(fixture);
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
  });

  it('migrates the legacy "this week" key to a forever dismissal and removes old keys', async () => {
    localStorage.setItem(`${LEGACY_WEEKLY_DISMISS_PREFIX}3:${WEEK}`, '1');
    localStorage.setItem(`${LEGACY_WEEKLY_DISMISS_PREFIX}3:2026-11-16`, '1');
    localStorage.setItem(`${LEGACY_WEEKLY_DISMISS_PREFIX}9:${WEEK}`, '1');
    localStorage.setItem('unrelated', 'keep');
    const { fixture, el } = await render();
    await settle(fixture);
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const key = `${BANNER_DISMISS_KEY_PREFIX}:7:store-3:${WEEKLY_REPORT_BANNER_ID}`;
    const raw = JSON.parse(localStorage.getItem(key)!);
    expect(raw).toEqual(jasmine.objectContaining({ type: 'forever', version: WEEK }));
    expect(
      Object.keys(localStorage).filter((k) => k.startsWith(LEGACY_WEEKLY_DISMISS_PREFIX)),
    ).toEqual([]);
    expect(localStorage.getItem('unrelated')).toBe('keep');
  });

  it('a legacy key of another week does not hide this week, but is removed', async () => {
    localStorage.setItem(`${LEGACY_WEEKLY_DISMISS_PREFIX}3:2026-11-16`, '1');
    const { fixture, el } = await render();
    await settle(fixture);
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
    expect(localStorage.getItem(`${LEGACY_WEEKLY_DISMISS_PREFIX}3:2026-11-16`)).toBeNull();
  });

  it('another user on the same browser still sees it', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement).click();
    await settle(fixture);
    (el.querySelector('.dismissible-banner__forever') as HTMLButtonElement).click();
    await settle(fixture);
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    userId.set(8);
    await settle(fixture);
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
  });

  it('is hidden once the report was opened (viewed_at)', async () => {
    latest.set(report({ viewed_at: '2026-11-30T10:00:00Z' }));
    const { el } = await render();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
  });

  for (const rootFontSize of [undefined, '20px']) {
    it(`at rest on a 360px phone it is <= 60px with the X whole (root font ${rootFontSize ?? 'default'})`, async () => {
      latest.set(report({ tier: 'STELLAR' }));
      const { el } = await render();
      const banner = el.querySelector('.dismissible-banner') as HTMLElement;
      const { viewportWidth, height, clipped } = await phoneLayout(banner, {
        root: '.dismissible-banner',
        controls: ['.dismissible-banner__close', '.dismissible-banner__toggle'],
        rootFontSize,
      });
      expect(viewportWidth).toBe(360);
      expect(height).toBeGreaterThan(0);
      expect(height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
      expect(clipped).toEqual([]);
    });
  }
});
