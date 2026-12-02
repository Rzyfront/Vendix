import { TestBed } from '@angular/core/testing';
import { Component, provideZonelessChangeDetection, signal } from '@angular/core';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX,
  DismissibleBannerComponent,
} from './dismissible-banner.component';
import { BannerDismissService, DAY_MS } from './banner-dismiss.service';

@Component({
  standalone: true,
  imports: [DismissibleBannerComponent],
  template: `
    <app-dismissible-banner
      bannerId="test-banner"
      title="Nómina puede ayudarte a vender mejor"
      detail="Texto largo que en reposo solo se ve truncado en una línea."
      [allowForever]="allowForever()"
      [snooze]="snooze()"
    >
      <a class="test-cta" href="/x">Configurar</a>
    </app-dismissible-banner>
  `,
})
class HostComponent {
  readonly allowForever = signal(true);
  readonly snooze = signal<number | 'session'>(7 * DAY_MS);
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
});
