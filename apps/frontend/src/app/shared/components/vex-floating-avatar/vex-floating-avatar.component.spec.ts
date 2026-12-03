import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { VexFloatingAvatarComponent } from './vex-floating-avatar.component';
import {
  VEX_FAB_BUBBLE_MS,
  VEX_FAB_CROSSFADE_MS,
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

  const component = (): VexFloatingAvatarComponent => fixture.componentInstance;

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

  it('shows only the figure: no solid disc, border or box shadow behind Vex', async () => {
    await create();

    const link = getComputedStyle(
      host.querySelector<HTMLElement>('[data-testid="vex-floating-avatar"]')!,
    );
    expect(link.backgroundColor).toBe('rgba(0, 0, 0, 0)');
    expect(link.backgroundImage).toBe('none');
    expect(link.borderTopWidth).toBe('0px');
    expect(link.boxShadow).toBe('none');
    // The only separation from the page is a shadow that follows the figure.
    expect(link.filter).toContain('drop-shadow');
    // The tap target keeps its size.
    expect(link.width).toBe('56px');
    expect(link.height).toBe('56px');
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
    // Only the line is announced, never the close button.
    const announce = host.querySelector('[data-testid="vex-fab-announce"]')!;
    expect(announce.getAttribute('aria-live')).toBe('polite');
    expect(announce.textContent!.trim()).toBe(VEX_FAB_GREETINGS[0]);
    expect(host.querySelectorAll('[aria-live]').length).toBe(1);
    expect(announce.querySelector('button')).toBeNull();

    // Closes by itself after a few seconds and returns to frame 1.
    tick(VEX_FAB_BUBBLE_MS - 1);
    expect(bubble()).not.toBeNull();
    tick(1);
    expect(bubble()).toBeNull();
    expect(activeFrame()).toBe(0);
    expect(isWaving()).toBeFalse();
    expect(announce.textContent!.trim()).toBe('');
  });

  it('crossfades over the previous frame, which stays opaque underneath until the new one is in', async () => {
    await create();
    tick(VEX_FAB_CYCLE_MIN_MS + VEX_FAB_FRAME_MS);
    expect(activeFrame()).toBe(1);

    const frameEl = (i: number): HTMLImageElement =>
      host.querySelector<HTMLImageElement>(`[data-frame="${i}"]`)!;
    expect(frameEl(0).classList).toContain('vex-floating-avatar__frame--prev');
    expect(getComputedStyle(frameEl(0)).opacity).toBe('1');
    expect(Number(getComputedStyle(frameEl(1)).zIndex)).toBeGreaterThan(
      Number(getComputedStyle(frameEl(0)).zIndex),
    );

    tick(VEX_FAB_CROSSFADE_MS);
    expect(host.querySelector('.vex-floating-avatar__frame--prev')).toBeNull();
    expect(activeFrame()).toBe(1);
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

  it('keeps every animation and fade timing under the global reduced-motion rule', async () => {
    // Same declarations as the reduced-motion block in styles.scss, without
    // the media query so it applies here.
    const globalRule = document.createElement('style');
    globalRule.textContent = `
      *, *::before, *::after {
        animation-duration: 0.001ms !important;
        animation-iteration-count: 1 !important;
        transition-duration: 0.001ms !important;
      }`;
    document.head.appendChild(globalRule);
    try {
      await create();
      const css = (selector: string): CSSStyleDeclaration =>
        getComputedStyle(host.querySelector(selector)!);

      expect(getComputedStyle(host).transitionDuration).toBe('0.3s, 0s');
      expect(css('.vex-fab__float').animationDuration).toBe('3.6s');
      expect(css('.vex-fab__float').animationIterationCount).toBe('infinite');
      expect(css('.vex-floating-avatar__frame').transitionDuration).toBe('0.3s');

      tick(VEX_FAB_CYCLE_MIN_MS);
      playToGreeting();
      expect(css('.vex-fab__wave--greeting').animationDuration).toBe('0.65s');
      expect(css('.vex-fab__bubble').animationDuration).toBe('0.22s');

      await navigate('/admin/vex');
      expect(isHidden()).toBeTrue();
      expect(getComputedStyle(host).transitionDuration).toBe('0.3s, 0s');
    } finally {
      globalRule.remove();
    }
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

  describe('bubble and keyboard', () => {
    const bubbleEl = (): HTMLElement => bubble()!;
    const link = (): HTMLElement =>
      host.querySelector<HTMLElement>('[data-testid="vex-floating-avatar"]')!;

    beforeEach(async () => {
      await create();
      tick(VEX_FAB_CYCLE_MIN_MS);
      playToGreeting();
      expect(bubble()).not.toBeNull();
    });

    it('closes with Escape and moves the focus back to the floating button', () => {
      const text = host.querySelector<HTMLElement>('[data-testid="vex-fab-bubble-open"]')!;
      text.focus();
      expect(document.activeElement).toBe(text);

      text.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      render();

      expect(bubble()).toBeNull();
      expect(activeFrame()).toBe(0);
      expect(document.activeElement).toBe(link());
    });

    it('moves the focus back to the button when closed by hand from the close button', () => {
      const close = host.querySelector<HTMLElement>('[data-testid="vex-fab-bubble-close"]')!;
      close.focus();
      close.click();
      render();

      expect(bubble()).toBeNull();
      expect(document.activeElement).toBe(link());
    });

    it('moves the focus back to the button when it closes by itself', () => {
      const close = host.querySelector<HTMLElement>('[data-testid="vex-fab-bubble-close"]')!;
      close.focus();
      // Focus left the bubble's auto-close running (no focusin seen).
      component().onBubbleFocusOut(new FocusEvent('focusout'));
      tick(VEX_FAB_BUBBLE_MS);

      expect(bubble()).toBeNull();
      expect(document.activeElement).toBe(link());
    });

    it('does not steal the focus when it was elsewhere', () => {
      const outside = document.createElement('button');
      document.body.appendChild(outside);
      outside.focus();
      try {
        tick(VEX_FAB_BUBBLE_MS);
        expect(bubble()).toBeNull();
        expect(document.activeElement).toBe(outside);
      } finally {
        outside.remove();
      }
    });

    it('pauses the auto-close while hovered and resumes the time left on leave', () => {
      tick(2_000);
      bubbleEl().dispatchEvent(new MouseEvent('mouseenter'));
      tick(VEX_FAB_BUBBLE_MS * 3);
      expect(bubble()).not.toBeNull();

      bubbleEl().dispatchEvent(new MouseEvent('mouseleave'));
      tick(VEX_FAB_BUBBLE_MS - 2_000 - 1);
      expect(bubble()).not.toBeNull();
      tick(1);
      expect(bubble()).toBeNull();
    });

    it('pauses the auto-close while focused inside and resumes when focus leaves', () => {
      const text = host.querySelector<HTMLElement>('[data-testid="vex-fab-bubble-open"]')!;
      const close = host.querySelector<HTMLElement>('[data-testid="vex-fab-bubble-close"]')!;
      bubbleEl().dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      tick(VEX_FAB_BUBBLE_MS * 3);
      expect(bubble()).not.toBeNull();

      // Moving between the two buttons of the bubble keeps it paused.
      text.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: close }));
      tick(VEX_FAB_BUBBLE_MS * 3);
      expect(bubble()).not.toBeNull();

      close.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
      tick(VEX_FAB_BUBBLE_MS);
      expect(bubble()).toBeNull();
    });
  });

  describe('on destroy', () => {
    const listeners = (): {
      added: jasmine.Spy;
      removed: jasmine.Spy;
    } => ({
      added: spyOn(document, 'addEventListener').and.callThrough(),
      removed: spyOn(document, 'removeEventListener').and.callThrough(),
    });

    it('removes the visibilitychange listener it added', async () => {
      const { added, removed } = listeners();
      await create();
      const handler = added.calls
        .allArgs()
        .find(([type]) => type === 'visibilitychange')![1];

      fixture.destroy();
      expect(removed).toHaveBeenCalledWith('visibilitychange', handler);

      // A tab coming back must not re-arm anything (no render: it is destroyed).
      hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      jasmine.clock().tick(VEX_FAB_CYCLE_MAX_MS * 2);
      expect(component().frame()).toBe(0);
    });

    it('leaves no cycle timer behind while waiting', async () => {
      await create();
      tick(1_000);
      fixture.destroy();

      jasmine.clock().tick(VEX_FAB_CYCLE_MAX_MS * 2);
      // A live cycle timer would have started 1 → 5.
      expect(component().frame()).toBe(0);
    });

    it('leaves no frame or crossfade timer behind mid-cycle', async () => {
      await create();
      tick(VEX_FAB_CYCLE_MIN_MS + VEX_FAB_FRAME_MS);
      expect(component().frame()).toBe(1);
      expect(component().prevFrame()).toBe(0);
      fixture.destroy();

      jasmine.clock().tick(VEX_FAB_CYCLE_MAX_MS * 2);
      expect(component().frame()).toBe(1);
      expect(component().prevFrame()).toBe(0);
    });

    it('leaves no bubble timer behind while greeting', async () => {
      await create();
      tick(VEX_FAB_CYCLE_MIN_MS);
      playToGreeting();
      fixture.destroy();

      jasmine.clock().tick(VEX_FAB_BUBBLE_MS * 2);
      // A live auto-close would have cleared the greeting.
      expect(component().greeting()).not.toBeNull();
    });
  });
});
