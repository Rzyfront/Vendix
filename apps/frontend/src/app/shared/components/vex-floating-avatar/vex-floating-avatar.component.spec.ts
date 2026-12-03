import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { VexFloatingAvatarComponent } from './vex-floating-avatar.component';
import {
  VEX_FAB_BUBBLE_MS,
  VEX_FAB_CYCLE_MAX_MS,
  VEX_FAB_CYCLE_MIN_MS,
  VEX_FAB_FRAME_MS,
  VEX_FAB_FRAMES,
  VEX_FAB_GREETINGS,
  VEX_FAB_GREETING_FRAME,
  nextVexFabCycleDelay,
  pickVexFabGreeting,
} from './vex-floating-avatar.constants';
import { VexPanelPresenceService } from './vex-panel-presence.service';

@Component({ standalone: true, template: '' })
class BlankPage {}

/**
 * Floating Vex button. The harness is zoneless: time runs on the Jasmine
 * clock and promises (router navigation) are flushed by hand.
 */
describe('VexFloatingAvatarComponent', () => {
  let fixture: ComponentFixture<VexFloatingAvatarComponent>;
  let router: Router;
  let host: HTMLElement;
  let random: jasmine.Spy;
  let hidden: boolean;

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  const render = (): void => {
    TestBed.tick();
    fixture.detectChanges();
  };

  const tick = (ms: number): void => {
    jasmine.clock().tick(ms);
    render();
  };

  const navigate = async (url: string): Promise<void> => {
    await router.navigateByUrl(url);
    await flush();
    render();
  };

  const activeFrame = (): number => {
    const active = host.querySelectorAll<HTMLImageElement>(
      '.vex-floating-avatar__frame--active',
    );
    expect(active.length).toBe(1);
    return Number(active[0].dataset['frame']);
  };

  const bubble = (): HTMLElement | null =>
    host.querySelector('[data-testid="vex-fab-bubble"]');

  const bubbleText = (): string =>
    host
      .querySelector('[data-testid="vex-fab-bubble-open"]')!
      .textContent!.trim();

  const isWaving = (): boolean =>
    host
      .querySelector('[data-testid="vex-fab-wave"]')!
      .classList.contains('vex-fab__wave--greeting');

  const isHidden = (): boolean =>
    host.classList.contains('vex-fab--hidden') &&
    host.getAttribute('aria-hidden') === 'true' &&
    host.hasAttribute('inert');

  const setTabHidden = (value: boolean): void => {
    hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
    render();
  };

  /** Runs frames 1 → 5 → greeting from the moment the cycle fires. */
  const playToGreeting = (): void => {
    for (let i = 1; i <= VEX_FAB_GREETING_FRAME; i++) tick(VEX_FAB_FRAME_MS);
  };

  async function create(initialUrl = '/admin/dashboard'): Promise<void> {
    TestBed.configureTestingModule({
      imports: [VexFloatingAvatarComponent],
      providers: [
        provideRouter([
          { path: 'admin/vex', component: BlankPage },
          { path: 'admin/vex/:id', component: BlankPage },
          { path: '**', component: BlankPage },
        ]),
      ],
    });
    router = TestBed.inject(Router);
    await router.navigateByUrl(initialUrl);
    await flush();
    fixture = TestBed.createComponent(VexFloatingAvatarComponent);
    host = fixture.nativeElement;
    render();
  }

  beforeEach(() => {
    hidden = false;
    spyOnProperty(document, 'hidden', 'get').and.callFake(() => hidden);
    // 0 → shortest wait (5 min) and the first greeting line.
    random = spyOn(Math, 'random').and.returnValue(0);
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 2, 10, 0, 0));
  });

  afterEach(() => {
    fixture?.destroy();
    jasmine.clock().uninstall();
  });

  it('stacks the six new frames (not the header avatar) so all are preloaded, frame 1 visible', async () => {
    await create();

    const images = Array.from(
      host.querySelectorAll<HTMLImageElement>('.vex-floating-avatar__frame'),
    );
    expect(images.map((img) => img.getAttribute('src'))).toEqual([
      ...VEX_FAB_FRAMES,
    ]);
    expect(images.every((img) => !img.src.includes('vexicon'))).toBeTrue();
    expect(activeFrame()).toBe(0);
    expect(bubble()).toBeNull();
    expect(isHidden()).toBeFalse();
  });

  it('plays 1 → 5 → greeting with the bubble and the wave, then crossfades back to 1', async () => {
    await create();

    tick(VEX_FAB_CYCLE_MIN_MS - 1);
    expect(activeFrame()).toBe(0);

    tick(1);
    const seen: number[] = [activeFrame()];
    for (let i = 1; i <= VEX_FAB_GREETING_FRAME; i++) {
      expect(bubble()).toBeNull();
      tick(VEX_FAB_FRAME_MS);
      seen.push(activeFrame());
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
    expect(bubble()).not.toBeNull();
    expect(bubbleText()).toBe(VEX_FAB_GREETINGS[0]);
    expect(isWaving()).toBeTrue();
    expect(host.querySelector('.vex-fab__live')!.getAttribute('aria-live')).toBe(
      'polite',
    );

    // Closes by itself after a few seconds and returns to frame 1.
    tick(VEX_FAB_BUBBLE_MS - 1);
    expect(bubble()).not.toBeNull();
    tick(1);
    expect(bubble()).toBeNull();
    expect(activeFrame()).toBe(0);
    expect(isWaving()).toBeFalse();
  });

  it('waits a random 5–10 min between cycles, recomputed every time', async () => {
    // First wait: random 0 → 5 min. Second wait: random ≈1 → 10 min.
    random.and.returnValues(0, 0, 0.999999, 0.5);
    await create();

    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();
    tick(VEX_FAB_BUBBLE_MS);
    expect(activeFrame()).toBe(0);

    tick(VEX_FAB_CYCLE_MAX_MS - 2);
    expect(activeFrame()).toBe(0);
    tick(2 + VEX_FAB_FRAME_MS);
    expect(activeFrame()).toBe(1);
  });

  it('keeps every computed wait inside [5 min, 10 min]', () => {
    for (const r of [0, 0.25, 0.5, 0.75, 0.999999]) {
      const delay = nextVexFabCycleDelay(() => r);
      expect(delay).toBeGreaterThanOrEqual(VEX_FAB_CYCLE_MIN_MS);
      expect(delay).toBeLessThanOrEqual(VEX_FAB_CYCLE_MAX_MS);
    }
    expect(nextVexFabCycleDelay(() => 0)).not.toBe(
      nextVexFabCycleDelay(() => 0.5),
    );
  });

  it('never shows the same line twice in a row', async () => {
    await create();

    const lines: string[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
      tick(VEX_FAB_CYCLE_MIN_MS);
      playToGreeting();
      lines.push(bubbleText());
      tick(VEX_FAB_BUBBLE_MS);
    }
    expect(lines[0]).not.toBe(lines[1]);
    expect(lines[1]).not.toBe(lines[2]);

    for (let last = 0; last < VEX_FAB_GREETINGS.length; last++) {
      for (const r of [0, 0.3, 0.6, 0.999999]) {
        const next = pickVexFabGreeting(last, () => r);
        expect(next).not.toBe(last);
        expect(next).toBeGreaterThanOrEqual(0);
        expect(next).toBeLessThan(VEX_FAB_GREETINGS.length);
      }
    }
  });

  it('closes the bubble by hand with the close button and schedules the next cycle', async () => {
    await create();
    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();

    const close = host.querySelector<HTMLButtonElement>(
      '[data-testid="vex-fab-bubble-close"]',
    )!;
    expect(close.getAttribute('aria-label')).toBe('Cerrar mensaje de Vex');
    expect(close.querySelector('app-icon')).not.toBeNull();
    close.click();
    render();

    expect(bubble()).toBeNull();
    expect(activeFrame()).toBe(0);

    tick(VEX_FAB_CYCLE_MIN_MS + VEX_FAB_FRAME_MS);
    expect(activeFrame()).toBe(1);
  });

  it('opens Vex when the bubble is tapped, and then fades the button out', async () => {
    await create();
    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();

    host
      .querySelector<HTMLButtonElement>('[data-testid="vex-fab-bubble-open"]')!
      .click();
    await flush();
    render();

    expect(router.url).toBe('/admin/vex');
    expect(bubble()).toBeNull();
    expect(isHidden()).toBeTrue();
  });

  it('hides on the Vex view (and its subroutes), never greets there, and comes back with a fresh wait', async () => {
    await create('/admin/vex/12');
    expect(isHidden()).toBeTrue();

    tick(VEX_FAB_CYCLE_MAX_MS * 3);
    expect(activeFrame()).toBe(0);
    expect(bubble()).toBeNull();

    await navigate('/admin/products');
    expect(isHidden()).toBeFalse();
    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();
    expect(bubble()).not.toBeNull();
  });

  it('cuts a running greeting short when Vex opens mid-cycle', async () => {
    await create();
    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();
    expect(bubble()).not.toBeNull();

    await navigate('/admin/vex');
    expect(isHidden()).toBeTrue();
    expect(bubble()).toBeNull();
    expect(activeFrame()).toBe(0);

    tick(VEX_FAB_BUBBLE_MS + VEX_FAB_CYCLE_MAX_MS);
    expect(bubble()).toBeNull();
  });

  it('does not treat look-alike routes as the Vex view', async () => {
    await create('/admin/vexx');
    expect(isHidden()).toBeFalse();
  });

  it('hides while an embedded Vex panel is open and reappears when it closes', async () => {
    await create();
    const presence = TestBed.inject(VexPanelPresenceService);

    const release = presence.register();
    render();
    expect(isHidden()).toBeTrue();
    tick(VEX_FAB_CYCLE_MAX_MS * 2);
    expect(bubble()).toBeNull();
    expect(activeFrame()).toBe(0);

    release();
    release(); // releasing twice must not unbalance the counter
    render();
    expect(isHidden()).toBeFalse();
    expect(presence.anyOpen()).toBeFalse();

    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();
    expect(bubble()).not.toBeNull();
  });

  it('still animates when the OS asks for reduced motion', async () => {
    spyOn(window, 'matchMedia').and.callFake(
      (query: string) =>
        ({
          matches: query.includes('reduce'),
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    await create();

    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();
    expect(activeFrame()).toBe(VEX_FAB_GREETING_FRAME);
    expect(isWaving()).toBeTrue();
    expect(bubble()).not.toBeNull();

    const styles = Array.from(document.querySelectorAll('style'))
      .map((style) => style.textContent ?? '')
      .filter((css) => css.includes('vex-fab__float'));
    expect(styles.length).toBeGreaterThan(0);
    expect(styles.some((css) => css.includes('prefers-reduced-motion'))).toBeFalse();
  });

  it('pauses the wait while the tab is hidden and resumes with what was left', async () => {
    await create();

    tick(100_000);
    setTabHidden(true);
    tick(VEX_FAB_CYCLE_MAX_MS * 2);
    expect(activeFrame()).toBe(0);
    expect(bubble()).toBeNull();

    setTabHidden(false);
    tick(VEX_FAB_CYCLE_MIN_MS - 100_000 - 1);
    expect(activeFrame()).toBe(0);
    tick(1 + VEX_FAB_FRAME_MS);
    expect(activeFrame()).toBe(1);
  });

  it('drops a greeting when the tab is hidden mid-cycle', async () => {
    await create();
    tick(VEX_FAB_CYCLE_MIN_MS);
    playToGreeting();

    setTabHidden(true);
    expect(bubble()).toBeNull();
    expect(activeFrame()).toBe(0);
  });

  it('clears its timers on destroy', async () => {
    await create();
    tick(VEX_FAB_CYCLE_MIN_MS);
    tick(VEX_FAB_FRAME_MS);

    fixture.destroy();
    expect(() => jasmine.clock().tick(VEX_FAB_CYCLE_MAX_MS * 2)).not.toThrow();
  });
});
