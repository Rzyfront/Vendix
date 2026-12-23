import { TestBed } from '@angular/core/testing';
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX,
  DismissibleBannerComponent,
  DismissibleBannerTone,
} from './dismissible-banner.component';
import { BannerDismissService, DAY_MS } from './banner-dismiss.service';
import { phoneLayout } from '../../testing/phone-layout';
import {
  bannerModalButton as modalButton,
  bannerModalRadio as modalRadio,
  chooseInBannerModal as chooseInModal,
} from '../../testing/banner-dismiss-modal.testing';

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
      [maxSnoozeMs]="maxSnoozeMs()"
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
  readonly maxSnoozeMs = signal<number | null>(null);
}

const LONG_TITLE =
  'Tu suscripción entró en gracia crítica y pronto se suspenderá el servicio de todas tus tiendas';
const LONG_DETAIL =
  'Tu pago está vencido hace 12 días. 2 días restantes antes de la suspensión total. Además, tu renovación automática falló y quedó pausada.';

const BANNER_CONTROLS = ['.dismissible-banner__close', '.dismissible-banner__toggle'];

function measure(banner: HTMLElement, tone: DismissibleBannerTone, rootFontSize?: string) {
  const controls =
    tone === 'warning' || tone === 'danger'
      ? [...BANNER_CONTROLS, '[bannerPrimary]']
      : BANNER_CONTROLS;
  return phoneLayout(banner, { root: '.dismissible-banner', controls, rootFontSize });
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

  it('expands only when the user asks (detail and actions)', async () => {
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
  });

  it('QUI-1286: the X opens "¿Cuándo quieres que te lo recordemos?" and the banner stays', async () => {
    const { fixture, el } = await render();
    const close = el.querySelector('.dismissible-banner__close') as HTMLButtonElement;
    expect(close.getAttribute('aria-haspopup')).toBe('dialog');
    close.click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.body.textContent).toContain('¿Cuándo quieres que te lo recordemos?');
    expect(modalRadio('Mañana')).not.toBeNull();
    expect(modalRadio('En una semana')!.checked).toBeTrue();
    expect(modalRadio('En un mes')).not.toBeNull();
    expect(document.querySelector('[data-testid="banner-dismiss-forever"]')).not.toBeNull();
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('Escape closes the modal without hiding the banner', async () => {
    const { fixture, el } = await render();
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.querySelector('[data-testid="banner-dismiss-modal"]')).toBeNull();
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('"En una semana" snoozes 7 days', async () => {
    const { fixture, el } = await render();
    chooseInModal(() => fixture.detectChanges(), el, { remind: 'En una semana' });
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const service = TestBed.inject(BannerDismissService);
    const raw = JSON.parse(localStorage.getItem(service.storageKey('test-banner')!)!);
    expect(raw.type).toBe('snoozed');
    const days = (new Date(raw.until).getTime() - new Date(raw.at).getTime()) / DAY_MS;
    expect(days).toBe(7);
  });

  it('"No volver a mostrar" hides it for good', async () => {
    const { fixture, el } = await render();
    chooseInModal(() => fixture.detectChanges(), el, { forever: true });
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    const service = TestBed.inject(BannerDismissService);
    const raw = JSON.parse(localStorage.getItem(service.storageKey('test-banner')!)!);
    expect(raw.type).toBe('forever');
  });

  it('legal obligations (allowForever=false + 15-day cap): no checkbox, at most 15 days', async () => {
    const { fixture, el } = await render((host) => {
      host.allowForever.set(false);
      host.maxSnoozeMs.set(15 * DAY_MS);
    });
    (el.querySelector('.dismissible-banner__close') as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();
    expect(document.querySelector('[data-testid="banner-dismiss-forever"]')).toBeNull();
    expect(modalRadio('En un mes')).toBeNull();
    expect(modalRadio('En 15 días')).not.toBeNull();
    expect(
      document.querySelector('[data-testid="banner-dismiss-required-note"]')?.textContent,
    ).toContain('15 días');
    modalRadio('En 15 días')!.click();
    fixture.detectChanges();
    modalButton('Ocultar aviso')!.click();
    fixture.detectChanges();
    await fixture.whenStable();
    const service = TestBed.inject(BannerDismissService);
    const raw = JSON.parse(localStorage.getItem(service.storageKey('test-banner')!)!);
    expect(raw.type).toBe('snoozed');
    expect((new Date(raw.until).getTime() - new Date(raw.at).getTime()) / DAY_MS).toBe(15);
  });

  it('legal obligations: a "forever" stored outside the modal does not hide it', async () => {
    const service = TestBed.inject(BannerDismissService);
    const key = service.storageKey('test-banner')!;
    localStorage.setItem(key, JSON.stringify({ type: 'forever', at: new Date().toISOString() }));
    const { el } = await render((host) => {
      host.allowForever.set(false);
      host.maxSnoozeMs.set(15 * DAY_MS);
    });
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
  });

  it('at rest on a 360px phone the banner is <= 60px tall with long title and detail', async () => {
    for (const tone of ['primary', 'danger'] as DismissibleBannerTone[]) {
      const { el } = await render((host) => {
        host.title.set(LONG_TITLE);
        host.detail.set(LONG_DETAIL);
        host.tone.set(tone);
      });
      const banner = el.querySelector('.dismissible-banner') as HTMLElement;
      const { viewportWidth, height, clipped } = await measure(banner, tone);
      expect(viewportWidth).toBe(360);
      expect(height).toBeGreaterThan(0);
      expect(height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
      expect(clipped).withContext(`tone ${tone}`).toEqual([]);
    }
  });

  it('with a 20px root font the resting banner is still <= 60px and the X stays whole', async () => {
    for (const tone of ['primary', 'danger'] as DismissibleBannerTone[]) {
      const { el } = await render((host) => {
        host.title.set(LONG_TITLE);
        host.detail.set(LONG_DETAIL);
        host.tone.set(tone);
      });
      const banner = el.querySelector('.dismissible-banner') as HTMLElement;
      const { viewportWidth, height, clipped } = await measure(banner, tone, '20px');
      expect(viewportWidth).toBe(360);
      expect(height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
      expect(clipped).withContext(`tone ${tone} @20px`).toEqual([]);
    }
  });

  it('the hidden "Ver más" label uses the sr-only utility', async () => {
    const { el } = await render();
    const label = el.querySelector('.dismissible-banner__toggle-label') as HTMLElement;
    expect(label.classList).toContain('sr-only');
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
    chooseInModal(() => fixture.detectChanges(), el, { remind: 'Mañana' });
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const main = el.querySelector('main.test-main') as HTMLElement;
    expect(document.activeElement).toBe(main);
    expect(main.getAttribute('tabindex')).toBe('-1');
    // The tabindex is temporary: it goes away once focus leaves <main>.
    (el.querySelector('.test-next') as HTMLButtonElement).focus();
    main.blur();
    expect(main.hasAttribute('tabindex')).toBeFalse();
  });

  it('without actionLabel the title area is plain text', async () => {
    const { el } = await render();
    expect(el.querySelector('.dismissible-banner__text--action')).toBeNull();
  });
});

@Component({
  standalone: true,
  imports: [DismissibleBannerComponent],
  template: `
    <app-dismissible-banner
      bannerId="action-banner"
      title="Tu semana en Vendix"
      detail="¡Buena semana!"
      actionLabel="Abrir resumen semanal"
      (activate)="opened = opened + 1"
    />
  `,
})
class ActionHostComponent {
  opened = 0;
}

describe('DismissibleBannerComponent with actionLabel', () => {
  beforeEach(() => {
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
    localStorage.clear();
    TestBed.resetTestingModule();
  });

  it('the title area is a labelled button that emits activate; the X is separate', async () => {
    const fixture = TestBed.createComponent(ActionHostComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const action = el.querySelector('button.dismissible-banner__text--action') as HTMLButtonElement;
    expect(action.getAttribute('aria-label')).toBe('Abrir resumen semanal');
    action.click();
    expect(fixture.componentInstance.opened).toBe(1);
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
    const { height, clipped } = await phoneLayout(el.querySelector('.dismissible-banner') as HTMLElement, {
      root: '.dismissible-banner',
      controls: BANNER_CONTROLS,
    });
    expect(height).toBeLessThanOrEqual(DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX);
    expect(clipped).toEqual([]);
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
    chooseInModal(() => fixture.detectChanges(), el, { remind: 'Mañana' });
    await fixture.whenStable();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    expect(localStorage.length).toBe(0);
  });
});

describe('DismissibleBannerComponent snooze expiry (fake clock)', () => {
  /** Moves the fake clock in steps, flushing effects so timers re-arm. */
  function advance(ms: number): void {
    const step = 30 * 60_000;
    for (let left = ms; left > 0; left -= step) {
      jasmine.clock().tick(Math.min(step, left));
      TestBed.tick();
    }
  }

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

  it('"En una semana": hidden for 7 days, back when the week ends', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    chooseInModal(() => fixture.detectChanges(), el, { remind: 'En una semana' });
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    advance(7 * DAY_MS - 60_000);
    fixture.detectChanges();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    advance(2 * 60_000);
    fixture.detectChanges();
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
  });

  it('the banner reappears when the snooze expires, without reloading', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    chooseInModal(() => fixture.detectChanges(), el, { remind: 'Mañana' });
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    advance(DAY_MS - 60_000);
    fixture.detectChanges();
    expect(el.querySelector('.dismissible-banner')).toBeNull();
    advance(2 * 60_000);
    fixture.detectChanges();
    expect(el.querySelector('.dismissible-banner')).not.toBeNull();
  });
});
