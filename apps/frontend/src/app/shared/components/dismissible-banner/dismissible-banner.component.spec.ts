import { TestBed } from '@angular/core/testing';
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX,
  DismissibleBannerComponent,
  DismissibleBannerTone,
} from './dismissible-banner.component';
import { BannerDismissService, DAY_MS } from './banner-dismiss.service';

@Component({
  standalone: true,
  imports: [DismissibleBannerComponent],
  template: `
    <app-dismissible-banner
      bannerId="test-banner"
      [title]="title()"
      [detail]="detail()"
      [tone]="tone()"
      [allowForever]="allowForever()"
      [snooze]="snooze()"
    >
      <a class="test-cta" href="/x">Configurar</a>
      <a class="test-primary" bannerPrimary href="/pay">Pagar</a>
    </app-dismissible-banner>
    <main class="test-main"><button class="test-next">siguiente</button></main>
  `,
})
class HostComponent {
  readonly title = signal('Nómina puede ayudarte a vender mejor');
  readonly detail = signal('Texto largo que en reposo solo se ve truncado en una línea.');
  readonly tone = signal<DismissibleBannerTone>('primary');
  readonly allowForever = signal(true);
  readonly snooze = signal<number | 'session'>(7 * DAY_MS);
}

const LONG_TITLE =
  'Tu suscripción entró en gracia crítica y pronto se suspenderá el servicio de todas tus tiendas';
const LONG_DETAIL =
  'Tu pago está vencido hace 12 días. 2 días restantes antes de la suspensión total. Además, tu renovación automática falló y quedó pausada.';

/**
 * Karma runs a desktop-sized window, so `@media (min-width: 641px)` would
 * apply to the test page. To measure the real phone layout, the rendered
 * banner (with its emulated-encapsulation attributes) and every stylesheet
 * of the page are copied into a 360px-wide iframe, whose own viewport makes
 * the phone rules apply.
 */
async function phoneLayout(
  banner: HTMLElement,
): Promise<{ height: number; clipped: string[] }> {
  const iframe = document.createElement('iframe');
  iframe.style.cssText = 'width:360px;height:640px;border:0;position:absolute;left:-9999px';
  document.body.appendChild(iframe);
  try {
    const doc = iframe.contentDocument!;
    const css = Array.from(document.styleSheets)
      .map((sheet) => {
        try {
          return Array.from(sheet.cssRules).map((r) => r.cssText).join('\n');
        } catch {
          return '';
        }
      })
      .join('\n');
    doc.open();
    doc.write(
      `<!doctype html><html><head><style>body{margin:0}${css}</style></head><body>${banner.outerHTML}</body></html>`,
    );
    doc.close();
    expect(iframe.contentWindow!.innerWidth).toBe(360);
    const copy = doc.querySelector('.dismissible-banner') as HTMLElement;
    const box = copy.getBoundingClientRect();
    // Controls that must stay fully visible at rest (not cut by the cap).
    const clipped = ['.dismissible-banner__close', '.dismissible-banner__toggle', '[bannerPrimary]']
      .filter((selector) => {
        const node = copy.querySelector(selector);
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return rect.height < 40 || rect.top < box.top || rect.bottom > box.bottom || rect.right > box.right;
      });
    return { height: box.height, clipped };
  } finally {
    iframe.remove();
  }
}

/** Top-level (phone) CSS rule for the resting container. */
function restRuleMaxHeight(): string | null {
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(rules)) {
      if (
        rule instanceof CSSStyleRule &&
        rule.selectorText.includes('.dismissible-banner--rest') &&
        rule.style.maxHeight
      ) {
        return rule.style.maxHeight;
      }
    }
  }
  return null;
}

describe('DismissibleBannerComponent', () => {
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

  async function render(setup?: (host: HostComponent) => void) {
    const fixture = TestBed.createComponent(HostComponent);
    setup?.(fixture.componentInstance);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    return { fixture, el };
  }

  it('at rest has the explicit 60px max-height class and does not render the expanded text', async () => {
    const { el } = await render();
    const banner = el.querySelector('.dismissible-banner') as HTMLElement;
    expect(banner.classList).toContain('dismissible-banner--rest');
    expect(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX).toBe(60);
    expect(restRuleMaxHeight()).toBe('60px');
    expect(el.querySelector('.dismissible-banner__more')).toBeNull();
    expect(el.querySelector('.dismissible-banner__detail')).toBeNull();
    expect(el.querySelector('.dismissible-banner__forever')).toBeNull();
  });

  it('the close (X) sits inside the banner with a >=40px touch area and an aria-label', async () => {
    const { el } = await render();
    const banner = el.querySelector('.dismissible-banner') as HTMLElement;
    const close = el.querySelector('.dismissible-banner__close') as HTMLButtonElement;
    expect(banner.contains(close)).toBeTrue();
    expect(close.getAttribute('aria-label')).toBe('Cerrar aviso');
    const rect = close.getBoundingClientRect();
    expect(rect.height).toBeGreaterThanOrEqual(40);
    expect(rect.width).toBeGreaterThanOrEqual(40);
  });

  it('expands only when the user asks and offers "No volver a mostrar"', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')!.classList).toContain(
      'dismissible-banner--expanded',
    );
    expect(el.querySelector('.dismissible-banner__detail')?.textContent).toContain(
      'Texto largo',
    );
    expect(el.querySelector('.test-cta')).not.toBeNull();

    (el.querySelector('.dismissible-banner__forever') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const service = TestBed.inject(BannerDismissService);
    const raw = JSON.parse(localStorage.getItem(service.storageKey('test-banner')!)!);
    expect(raw.type).toBe('forever');
  });

  it('X snoozes for 7 days by default', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const service = TestBed.inject(BannerDismissService);
    const raw = JSON.parse(localStorage.getItem(service.storageKey('test-banner')!)!);
    expect(raw.type).toBe('snoozed');
    const days = (new Date(raw.until).getTime() - new Date(raw.at).getTime()) / DAY_MS;
    expect(days).toBe(7);
  });

  it('critical banners (allowForever=false) never offer "No volver a mostrar"', async () => {
    const { fixture, el } = await render((host) => {
      host.allowForever.set(false);
      host.snooze.set(DAY_MS);
    });
    (el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner__forever')).toBeNull();
    expect(el.querySelector('.dismissible-banner__note')?.textContent).toContain('24 horas');
  });

  it('at rest on a 360px phone the banner is <= 60px tall with long title and detail', async () => {
    for (const tone of ['primary', 'danger'] as DismissibleBannerTone[]) {
      const { el } = await render((host) => {
        host.title.set(LONG_TITLE);
        host.detail.set(LONG_DETAIL);
        host.tone.set(tone);
      });
      const banner = el.querySelector('.dismissible-banner') as HTMLElement;
      const { height, clipped } = await phoneLayout(banner);
      expect(height).toBeGreaterThan(0);
      expect(height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
      expect(clipped).withContext(`tone ${tone}`).toEqual([]);
    }
  });

  it('critical tones show the short CTA at rest; informative tones do not', async () => {
    const info = await render();
    expect(info.el.querySelector('.dismissible-banner__primary')).toBeNull();
    expect(info.el.querySelector('.test-primary')).toBeNull();
    TestBed.resetTestingModule();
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
    const critical = await render((host) => host.tone.set('danger'));
    const primary = critical.el.querySelector('.dismissible-banner__primary .test-primary');
    expect(primary).not.toBeNull();
    // Not duplicated inside the expandable actions.
    expect(critical.el.querySelector('.dismissible-banner__actions .test-primary')).toBeNull();
  });

  it('aria-controls only points to the panel while it exists', async () => {
    const { fixture, el } = await render();
    const toggle = el.querySelector('.dismissible-banner__toggle') as HTMLButtonElement;
    expect(toggle.hasAttribute('aria-controls')).toBeFalse();
    toggle.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const id = toggle.getAttribute('aria-controls')!;
    expect(el.querySelector(`#${id}`)).not.toBeNull();
  });

  it('closing moves focus to <main> instead of <body>', async () => {
    const { fixture, el } = await render();
    const close = el.querySelector('.dismissible-banner__close') as HTMLButtonElement;
    close.focus();
    close.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.activeElement).toBe(el.querySelector('main.test-main'));
    expect(el.querySelector('main')!.getAttribute('tabindex')).toBe('-1');
  });
});

describe('DismissibleBannerComponent without a user id', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: {
            userId: signal(null),
            userStore: signal({ id: 3 }),
            userOrganization: signal({ id: 1 }),
            selectedAppType: signal('STORE_ADMIN'),
          },
        },
      ],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  it('the X still hides the banner (in memory) and persists nothing', async () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    expect(localStorage.length).toBe(0);
  });
});

describe('DismissibleBannerComponent snooze expiry (fake clock)', () => {
  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-01T10:00:00Z'));
    localStorage.clear();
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
    TestBed.resetTestingModule();
    jasmine.clock().uninstall();
    localStorage.clear();
  });

  it('the banner reappears when the snooze expires, without reloading', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.componentInstance.snooze.set(DAY_MS);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    jasmine.clock().tick(DAY_MS - 60_000);
    fixture.detectChanges();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    jasmine.clock().tick(2 * 60_000);
    fixture.detectChanges();
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
  });
});
