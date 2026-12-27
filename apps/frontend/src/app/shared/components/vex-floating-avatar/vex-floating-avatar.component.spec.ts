import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { VexFloatingAvatarComponent } from './vex-floating-avatar.component';
import { VexFabPositionService } from './vex-fab-position.service';
import {
  VEX_FAB_BUBBLE_MS,
  VEX_FAB_CROSSFADE_MS,
  VEX_FAB_CYCLE_MAX_MS,
  VEX_FAB_CYCLE_MIN_MS,
  VEX_FAB_DEFAULT_OFFSET_PX,
  VEX_FAB_DRAG_THRESHOLD_PX,
  VEX_FAB_EDGE_MARGIN_PX,
  VEX_FAB_FRAME_MS,
  VEX_FAB_FRAMES,
  VEX_FAB_GREETINGS,
  VEX_FAB_GREETING_FRAME,
  VEX_FAB_MOOD_FRAMES,
  VEX_FAB_SCENES,
  VEX_FAB_POSITION_STORAGE_KEY,
  VEX_FAB_SETTLE_MS,
  VEX_FAB_SIZE_PX,
  VEX_FAB_WOBBLE_LEAD_MS,
  VEX_FAB_WOBBLE_MS,
  nextVexFabCycleDelay,
  pickVexFabGreeting,
} from './vex-floating-avatar.constants';
import {
  DEFAULT_VEX_PREFERENCES,
  VexPreferences,
  VexPreferencesService,
} from '../../../core/services/vex-preferences.service';
import {
  VexMood,
  VexTurnActivity,
  VexTurnActivityService,
} from '../../../core/services/vex-turn-activity.service';
import { VexVoiceAnnouncerService } from '../../../core/services/vex-voice-announcer.service';
import {
  DEFAULT_READING_PREFERENCES,
  panelReading,
} from '../../utils/panel-reading.util';
import { VexFabClearDirective } from './vex-fab-clear.directive';
import { VexPanelPresenceService } from './vex-panel-presence.service';

@Component({ standalone: true, template: '' })
class BlankPage {}

/**
 * Floating Vex button. The harness is zoneless: time runs on the Jasmine
 * clock and promises (router navigation) are flushed by hand.
 */
@Component({
  selector: 'app-page-with-payment-bar',
  imports: [VexFabClearDirective],
  template: `<div
    appVexFabClear
    style="position: fixed; top: 671px; left: 0; right: 0; height: 69px"
  ></div>`,
})
class PageWithPaymentBar {}

describe('VexFloatingAvatarComponent', () => {
  let fixture: ComponentFixture<VexFloatingAvatarComponent>;
  let router: Router;
  let host: HTMLElement;
  let random: jasmine.Spy;
  let hidden: boolean;
  const target = signal('/admin/vex');
  const mood = signal<VexMood | null>(null);
  const lead = signal<VexTurnActivity | null>(null);
  const tally = signal({ working: 0, ready: 0, needs: 0, failed: 0 });
  const speaking = signal(false);
  const blocked = signal(false);
  const preferences = signal<VexPreferences>(DEFAULT_VEX_PREFERENCES);
  const voice = {
    speaking,
    blocked,
    attached: 0,
    attach: () => {
      voice.attached++;
      return () => void voice.attached--;
    },
    mute: () => speaking.set(false),
    listen: () => blocked.set(false),
  };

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

  const fabLink = (): HTMLElement =>
    host.querySelector<HTMLElement>('[data-testid="vex-floating-avatar"]')!;

  const anchor = (): HTMLElement =>
    host.querySelector<HTMLElement>('[data-testid="vex-fab-anchor"]')!;

  const live = (): HTMLElement =>
    host.querySelector<HTMLElement>('[data-testid="vex-fab-live"]')!;

  /** Top-left corner of the button, read from the anchor's transform. */
  const position = (): { x: number; y: number } => {
    const match = /translate3d\((-?[\d.]+)px, (-?[\d.]+)px/.exec(
      anchor().style.transform,
    );
    expect(match).withContext(anchor().style.transform).not.toBeNull();
    return { x: Number(match![1]), y: Number(match![2]) };
  };

  /** Where a finger or the mouse grabs the button: its center. */
  const center = (): { x: number; y: number } => {
    const { x, y } = position();
    const size = TestBed.inject(VexFabPositionService).size();
    return { x: x + size / 2, y: y + size / 2 };
  };

  interface PointerOptions {
    pointerId?: number;
    pointerType?: 'mouse' | 'touch' | 'pen';
    /** 0 main, 1 middle (wheel), 2 secondary (right). */
    button?: number;
  }

  const pointer = (
    type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
    x: number,
    y: number,
    { pointerId = 1, pointerType = 'mouse', button = 0 }: PointerOptions = {},
  ): void => {
    fabLink().dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        pointerId,
        pointerType,
        isPrimary: true,
        button,
      }),
    );
    render();
  };

  /** Grabs the button by its center and moves it to `to`, without releasing. */
  const grabAndMove = (
    to: { x: number; y: number },
    options: PointerOptions = {},
  ): void => {
    const from = center();
    pointer('pointerdown', from.x, from.y, options);
    pointer('pointermove', (from.x + to.x) / 2, (from.y + to.y) / 2, options);
    pointer('pointermove', to.x, to.y, options);
  };

  /** A full drag of the button's center to `to`, released there. */
  const dragTo = (
    to: { x: number; y: number },
    options: PointerOptions = {},
  ): void => {
    grabAndMove(to, options);
    pointer('pointerup', to.x, to.y, options);
  };

  /** The click the browser fires on the link after a pointerup. */
  const clickLink = async (): Promise<void> => {
    fabLink().dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
    );
    await flush();
    render();
  };

  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => requestAnimationFrame(() => resolve()));

  async function create(initialUrl = '/admin/dashboard'): Promise<void> {
    TestBed.configureTestingModule({
      imports: [VexFloatingAvatarComponent],
      providers: [
        provideRouter([
          { path: 'admin/vex', component: BlankPage },
          { path: 'admin/vex/:id', component: BlankPage },
          { path: '**', component: BlankPage },
        ]),
        {
          provide: VexTurnActivityService,
          useValue: { target, mood, lead, tally },
        },
        { provide: VexVoiceAnnouncerService, useValue: voice },
        { provide: VexPreferencesService, useValue: { preferences } },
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
    localStorage.removeItem(VEX_FAB_POSITION_STORAGE_KEY);
    hidden = false;
    mood.set(null);
    lead.set(null);
    tally.set({ working: 0, ready: 0, needs: 0, failed: 0 });
    speaking.set(false);
    blocked.set(false);
    preferences.set(DEFAULT_VEX_PREFERENCES);
    spyOnProperty(document, 'hidden', 'get').and.callFake(() => hidden);
    // 0 → shortest wait (5 min) and the first greeting line.
    random = spyOn(Math, 'random').and.returnValue(0);
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 2, 10, 0, 0));
  });

  afterEach(() => {
    fixture?.destroy();
    jasmine.clock().uninstall();
    localStorage.removeItem(VEX_FAB_POSITION_STORAGE_KEY);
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
    // The size depends on the viewport: see "size per breakpoint" below.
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

  it('leads to the chat that waits for the person', async () => {
    target.set('/admin/vex/c/7');
    try {
      await create();
      expect(host.querySelector('a')!.getAttribute('href')).toBe(
        '/admin/vex/c/7',
      );
      tick(VEX_FAB_CYCLE_MIN_MS);
      playToGreeting();
      host
        .querySelector<HTMLButtonElement>('[data-testid="vex-fab-bubble-open"]')!
        .click();
      await flush();
      expect(router.url).toBe('/admin/vex/c/7');
    } finally {
      target.set('/admin/vex');
    }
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

      // The glide back to a side after a drag is pinned like the rest.
      dragTo({ x: 40, y: 40 });
      expect(css('.vex-fab__anchor--settling').transitionDuration).toBe('0.3s');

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

  describe('dragging (same rules as the old Vexi dock)', () => {
    const WIDTH = 1000;
    const HEIGHT = 800;
    let viewportWidth: number;
    let viewportHeight: number;

    const maxX = (): number =>
      viewportWidth - VEX_FAB_SIZE_PX - VEX_FAB_EDGE_MARGIN_PX;
    const maxY = (): number =>
      viewportHeight - VEX_FAB_SIZE_PX - VEX_FAB_EDGE_MARGIN_PX;

    const isSettling = (): boolean =>
      anchor().classList.contains('vex-fab__anchor--settling');

    const storedPosition = (): unknown => {
      const raw = localStorage.getItem(VEX_FAB_POSITION_STORAGE_KEY);
      return raw === null ? null : JSON.parse(raw);
    };

    const store = (value: object): void =>
      localStorage.setItem(VEX_FAB_POSITION_STORAGE_KEY, JSON.stringify(value));

    /** Window resized or phone rotated to `width` x `height`. */
    const resizeTo = (
      width: number,
      height: number,
      event: 'resize' | 'orientationchange' = 'resize',
    ): void => {
      viewportWidth = width;
      viewportHeight = height;
      window.dispatchEvent(new Event(event));
      render();
    };

    /** The browser took the pointer capture away from the button. */
    const loseCapture = (pointerId = 1): void => {
      fabLink().dispatchEvent(
        new PointerEvent('lostpointercapture', { bubbles: true, pointerId }),
      );
      render();
    };

    /** Opens the context menu on the button; true when it was cancelled. */
    const contextMenuCancelled = (): boolean => {
      const event = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
      });
      fabLink().dispatchEvent(event);
      return event.defaultPrevented;
    };

    /**
     * Drags to `to` and releases so the glide to the side starts from there.
     * The anchor's style is computed at the release point first (the glide's
     * "from"), and the glide is slowed down so it is still at its start when
     * the test grabs the button again.
     */
    const releaseIntoSlowGlide = (to: { x: number; y: number }): void => {
      grabAndMove(to);
      void getComputedStyle(anchor()).transform;
      pointer('pointerup', to.x, to.y);
      anchor().style.setProperty('transition-duration', '1000s', 'important');
    };

    beforeEach(() => {
      viewportWidth = WIDTH;
      viewportHeight = HEIGHT;
      spyOnProperty(window, 'innerWidth', 'get').and.callFake(
        () => viewportWidth,
      );
      spyOnProperty(window, 'innerHeight', 'get').and.callFake(
        () => viewportHeight,
      );
    });

    it('starts at the bottom-right spot it had while fixed, ready to be dragged', async () => {
      await create();

      expect(position()).toEqual({
        x: WIDTH - VEX_FAB_SIZE_PX - VEX_FAB_DEFAULT_OFFSET_PX,
        y: HEIGHT - VEX_FAB_SIZE_PX - VEX_FAB_DEFAULT_OFFSET_PX,
      });
      const link = getComputedStyle(fabLink());
      // Without it a finger would scroll the page instead of moving Vex.
      expect(link.touchAction).toBe('none');
      expect(link.cursor).toBe('grab');
      expect(link.userSelect).toBe('none');
      // A link or an image would otherwise start the browser's own drag.
      expect(fabLink().getAttribute('draggable')).toBe('false');
      host
        .querySelectorAll('.vex-floating-avatar__frame')
        .forEach((img) => expect(img.getAttribute('draggable')).toBe('false'));
      expect(storedPosition()).toBeNull();
    });

    it('follows the mouse past the threshold and glides to the nearest side on release', async () => {
      await create();

      grabAndMove({ x: 300, y: 400 });
      expect(component().gesture()).toBe('drag');
      expect(fabLink().classList).toContain('vex-floating-avatar--dragging');
      // The grab point stays under the pointer: no jump to center it.
      expect(position()).toEqual({
        x: 300 - VEX_FAB_SIZE_PX / 2,
        y: 400 - VEX_FAB_SIZE_PX / 2,
      });
      // No glide while the pointer drives the position.
      expect(isSettling()).toBeFalse();

      pointer('pointerup', 300, 400);
      expect(component().gesture()).toBe('idle');
      // Left half → left edge; the height is whatever the user chose.
      expect(position()).toEqual({
        x: VEX_FAB_EDGE_MARGIN_PX,
        y: 400 - VEX_FAB_SIZE_PX / 2,
      });
      expect(isSettling()).toBeTrue();

      tick(VEX_FAB_SETTLE_MS);
      expect(isSettling()).toBeFalse();
    });

    it('moves with a finger too and snaps to the right side from the right half', async () => {
      await create();

      dragTo({ x: 700, y: 200 }, { pointerId: 7, pointerType: 'touch' });

      expect(position()).toEqual({ x: maxX(), y: 200 - VEX_FAB_SIZE_PX / 2 });
    });

    it('ignores a second finger while the first one is dragging', async () => {
      await create();

      grabAndMove({ x: 300, y: 300 }, { pointerId: 7, pointerType: 'touch' });
      pointer('pointermove', 900, 700, { pointerId: 8, pointerType: 'touch' });
      pointer('pointerup', 900, 700, { pointerId: 8, pointerType: 'touch' });

      expect(component().gesture()).toBe('drag');
      expect(position()).toEqual({
        x: 300 - VEX_FAB_SIZE_PX / 2,
        y: 300 - VEX_FAB_SIZE_PX / 2,
      });
      pointer('pointerup', 300, 300, { pointerId: 7, pointerType: 'touch' });
      expect(component().gesture()).toBe('idle');
    });

    it('opens Vex on a tap, also with a tremor under the threshold', async () => {
      await create();
      const start = position();
      const from = center();

      pointer('pointerdown', from.x, from.y);
      pointer('pointermove', from.x + VEX_FAB_DRAG_THRESHOLD_PX, from.y);
      expect(component().gesture()).toBe('pending');
      pointer('pointerup', from.x + VEX_FAB_DRAG_THRESHOLD_PX, from.y);
      await clickLink();

      expect(router.url).toBe('/admin/vex');
      expect(position()).toEqual(start);
      expect(storedPosition()).toBeNull();
    });

    it('turns the press into a drag one pixel past the threshold, and then does not open Vex', async () => {
      await create();
      const start = position();
      const from = center();
      const past = VEX_FAB_DRAG_THRESHOLD_PX + 1;

      pointer('pointerdown', from.x, from.y);
      pointer('pointermove', from.x - past, from.y);
      expect(component().gesture()).toBe('drag');
      expect(position()).toEqual({ x: start.x - past, y: start.y });

      pointer('pointerup', from.x - past, from.y);
      await clickLink();
      expect(router.url).toBe('/admin/dashboard');
    });

    it('treats a press cancelled before the threshold as nothing: no tap, no move', async () => {
      await create();
      const start = position();
      const from = center();
      const finger = { pointerId: 7, pointerType: 'touch' } as const;

      pointer('pointerdown', from.x, from.y, finger);
      pointer('pointermove', from.x + 3, from.y, finger);
      pointer('pointercancel', from.x + 3, from.y, finger);

      expect(component().gesture()).toBe('idle');
      expect(router.url).toBe('/admin/dashboard');
      expect(position()).toEqual(start);
      expect(isSettling()).toBeFalse();
      expect(storedPosition()).toBeNull();

      // Nothing is left hanging: the next tap opens Vex.
      const next = { pointerId: 8, pointerType: 'touch' } as const;
      pointer('pointerdown', from.x, from.y, next);
      pointer('pointerup', from.x, from.y, next);
      await clickLink();
      expect(router.url).toBe('/admin/vex');
    });

    it('closes the gesture when the pointer capture is lost mid-drag, and ignores it once idle', async () => {
      await create();

      grabAndMove({ x: 300, y: 300 });
      loseCapture(1);
      expect(component().gesture()).toBe('idle');
      expect(position()).toEqual({
        x: VEX_FAB_EDGE_MARGIN_PX,
        y: 300 - VEX_FAB_SIZE_PX / 2,
      });
      expect(isSettling()).toBeTrue();
      tick(VEX_FAB_SETTLE_MS);

      // Not stuck: a new pointer drags it again.
      dragTo({ x: 700, y: 300 }, { pointerId: 2 });
      tick(VEX_FAB_SETTLE_MS);
      const landed = { x: maxX(), y: 300 - VEX_FAB_SIZE_PX / 2 };
      expect(position()).toEqual(landed);
      const stored = storedPosition();

      // The capture is always lost right after a pointerup: by then the
      // gesture is over and nothing happens.
      loseCapture(2);
      expect(component().gesture()).toBe('idle');
      expect(isSettling()).toBeFalse();
      expect(position()).toEqual(landed);
      expect(storedPosition()).toEqual(stored);
    });

    it('is caught where it is seen when grabbed again mid-glide, without jumping', async () => {
      await create();

      releaseIntoSlowGlide({ x: 300, y: 300 });
      expect(isSettling()).toBeTrue();
      expect(position().x).toBe(VEX_FAB_EDGE_MARGIN_PX);

      // Grabbed by the center of the button as painted (still at 300, 300).
      pointer('pointerdown', 300, 300);
      expect(isSettling()).toBeFalse();
      pointer('pointermove', 320, 300);
      expect(component().gesture()).toBe('drag');
      // Under the pointer, not at the side plus the pointer's travel.
      expect(position().x).toBeCloseTo(320 - VEX_FAB_SIZE_PX / 2, 0);
      expect(position().y).toBe(300 - VEX_FAB_SIZE_PX / 2);

      pointer('pointerup', 320, 300);
      expect(position()).toEqual({
        x: VEX_FAB_EDGE_MARGIN_PX,
        y: 300 - VEX_FAB_SIZE_PX / 2,
      });
      expect(isSettling()).toBeTrue();
    });

    it('still lands on its side when a tap catches the glide, and the tap opens Vex', async () => {
      await create();

      releaseIntoSlowGlide({ x: 300, y: 300 });
      pointer('pointerdown', 300, 300);
      // The glide stopped where the button was painted.
      expect(position().x).toBeCloseTo(300 - VEX_FAB_SIZE_PX / 2, 0);

      pointer('pointerup', 300, 300);
      expect(position()).toEqual({
        x: VEX_FAB_EDGE_MARGIN_PX,
        y: 300 - VEX_FAB_SIZE_PX / 2,
      });
      expect(isSettling()).toBeTrue();
      await clickLink();
      expect(router.url).toBe('/admin/vex');
    });

    it('drags only with the main mouse button and keeps the browser menu for the mouse', async () => {
      await create();
      const start = position();
      const from = center();

      for (const button of [2, 1]) {
        pointer('pointerdown', from.x, from.y, { button });
        pointer('pointermove', 300, 300, { button });
        expect(component().gesture()).withContext(`${button}`).toBe('idle');
        expect(position()).withContext(`${button}`).toEqual(start);
        pointer('pointerup', 300, 300, { button });
      }
      // Right click with the mouse: the browser's menu (open in a new tab).
      expect(contextMenuCancelled()).toBeFalse();

      // A long press with a finger or a pen never opens the system menu.
      for (const pointerType of ['touch', 'pen'] as const) {
        pointer('pointerdown', from.x, from.y, { pointerId: 7, pointerType });
        expect(contextMenuCancelled()).withContext(pointerType).toBeTrue();
        pointer('pointercancel', from.x, from.y, { pointerId: 7, pointerType });
      }
    });

    it('does not open Vex when a drag is released, and the next tap still does', async () => {
      await create();

      dragTo({ x: 300, y: 300 });
      await clickLink();
      expect(router.url).toBe('/admin/dashboard');
      expect(isHidden()).toBeFalse();

      tick(VEX_FAB_SETTLE_MS);
      const from = center();
      pointer('pointerdown', from.x, from.y);
      pointer('pointerup', from.x, from.y);
      await clickLink();
      expect(router.url).toBe('/admin/vex');
    });

    it('opens Vex with the keyboard right after a drag', async () => {
      await create();

      // Released drag whose click never came (the browser skipped it).
      dragTo({ x: 300, y: 300 });
      // Enter on a focused link: keydown, then the browser's click.
      fabLink().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await clickLink();

      expect(router.url).toBe('/admin/vex');
    });

    it('treats an interrupted drag (pointercancel) as an abort: it lands on its side', async () => {
      await create();

      grabAndMove({ x: 300, y: 300 });
      pointer('pointercancel', 300, 300);

      expect(component().gesture()).toBe('idle');
      expect(position()).toEqual({
        x: VEX_FAB_EDGE_MARGIN_PX,
        y: 300 - VEX_FAB_SIZE_PX / 2,
      });
      expect(router.url).toBe('/admin/dashboard');
    });

    it('never leaves the screen: clamped with the 12px margin on every side', async () => {
      await create();

      grabAndMove({ x: -500, y: -500 });
      expect(position()).toEqual({
        x: VEX_FAB_EDGE_MARGIN_PX,
        y: VEX_FAB_EDGE_MARGIN_PX,
      });

      pointer('pointermove', 5_000, 5_000);
      expect(position()).toEqual({ x: maxX(), y: maxY() });

      pointer('pointerup', 5_000, 5_000);
      expect(position()).toEqual({ x: maxX(), y: maxY() });
    });

    it('remembers the snapped spot under its own key, not the Vexi one', async () => {
      localStorage.removeItem('vendix_vexi_dock_position');
      await create();

      dragTo({ x: 300, y: 300 });

      expect(storedPosition()).toEqual({
        x: VEX_FAB_EDGE_MARGIN_PX,
        y: 300 - VEX_FAB_SIZE_PX / 2,
        side: 'left',
      });
      expect(localStorage.getItem('vendix_vexi_dock_position')).toBeNull();
    });

    it('does not store anything mid-drag, only where it landed', async () => {
      await create();

      grabAndMove({ x: 300, y: 300 });
      expect(storedPosition()).toBeNull();
    });

    it('comes back where it was left on the next visit', async () => {
      store({ x: VEX_FAB_EDGE_MARGIN_PX, y: 120, side: 'left' });
      await create();

      expect(position()).toEqual({ x: VEX_FAB_EDGE_MARGIN_PX, y: 120 });
    });

    it('reads a spot saved without its side by deducing the side from the center', async () => {
      const cases = [
        // Saved before the side was stored: right half, right edge.
        { saved: { x: 900, y: 700 }, expected: { x: maxX(), y: 700 } },
        // Unknown side: deduced too (left half, left edge).
        {
          saved: { x: 100, y: 100, side: 'top' },
          expected: { x: VEX_FAB_EDGE_MARGIN_PX, y: 100 },
        },
      ];
      for (const { saved, expected } of cases) {
        store(saved);
        await create();

        expect(position()).withContext(JSON.stringify(saved)).toEqual(expected);
        // Reading never rewrites what was stored.
        expect(storedPosition()).toEqual(saved);

        fixture.destroy();
        TestBed.resetTestingModule();
      }
    });

    it('pulls a remembered spot that is now off-screen back inside', async () => {
      localStorage.setItem(
        VEX_FAB_POSITION_STORAGE_KEY,
        JSON.stringify({ x: 5_000, y: -300 }),
      );
      await create();

      expect(position()).toEqual({ x: maxX(), y: VEX_FAB_EDGE_MARGIN_PX });
    });

    it('falls back to the default spot when the stored value is unreadable', async () => {
      localStorage.setItem(VEX_FAB_POSITION_STORAGE_KEY, '{"x":"left"}');
      await create();

      expect(position()).toEqual({
        x: WIDTH - VEX_FAB_SIZE_PX - VEX_FAB_DEFAULT_OFFSET_PX,
        y: HEIGHT - VEX_FAB_SIZE_PX - VEX_FAB_DEFAULT_OFFSET_PX,
      });
    });

    it('re-fits inside the screen on resize or rotation without rewriting the stored spot', async () => {
      const stored = {
        x: WIDTH - VEX_FAB_SIZE_PX - VEX_FAB_EDGE_MARGIN_PX,
        y: 700,
        side: 'right',
      };
      store(stored);
      await create();
      expect(position()).toEqual({ x: stored.x, y: stored.y });

      viewportWidth = 400;
      viewportHeight = 500;
      window.dispatchEvent(new Event('resize'));
      render();
      expect(position()).toEqual({ x: maxX(), y: maxY() });

      viewportWidth = 300;
      window.dispatchEvent(new Event('orientationchange'));
      render();
      expect(position()).toEqual({ x: maxX(), y: maxY() });

      expect(storedPosition()).toEqual(stored);
    });

    it('opens the bubble toward the inside of the screen from the side it parked on', async () => {
      await create();
      // Bottom-right: grows leftward and upward.
      expect(live().classList).not.toContain('vex-fab__live--left');
      expect(live().classList).not.toContain('vex-fab__live--below');

      dragTo({ x: 100, y: 100 });
      tick(VEX_FAB_SETTLE_MS);
      // Top-left: grows rightward and downward.
      expect(live().classList).toContain('vex-fab__live--left');
      expect(live().classList).toContain('vex-fab__live--below');

      tick(VEX_FAB_CYCLE_MIN_MS);
      playToGreeting();
      expect(bubble()).not.toBeNull();
      const placement = getComputedStyle(live());
      expect(placement.left).toBe('0px');
      expect(placement.top).toBe(`${VEX_FAB_SIZE_PX + 10}px`);
      // The tail points up at Vex from the bubble's left side.
      const tail = getComputedStyle(bubble()!, '::after');
      expect(tail.left).toBe('23.2px');
      expect(tail.borderTopColor).toBe('rgba(0, 0, 0, 0)');
      expect(tail.borderBottomColor).toBe('rgba(0, 0, 0, 0.82)');
    });

    describe('size per breakpoint (10 % bigger on desktop only)', () => {
      const DESKTOP = 1440;
      const sizeService = (): VexFabPositionService =>
        TestBed.inject(VexFabPositionService);
      const figure = (): CSSStyleDeclaration =>
        getComputedStyle(
          host.querySelector<HTMLElement>('.vex-floating-avatar__figure')!,
        );
      /** Painted box: the button and the anchor carrying the bubble. */
      const box = (): { link: string; anchor: string } => {
        const link = getComputedStyle(fabLink());
        const anchorBox = getComputedStyle(anchor());
        return {
          link: `${link.width}x${link.height}`,
          anchor: `${anchorBox.width}x${anchorBox.height}`,
        };
      };
      const rightEdge = (size: number): number =>
        viewportWidth - size - VEX_FAB_EDGE_MARGIN_PX;

      it('keeps the 56px box and the 36x52 figure on phones and tablets', async () => {
        for (const width of [390, 768, 1023]) {
          viewportWidth = width;
          await create();

          expect(sizeService().size()).withContext(`${width}`).toBe(56);
          expect(box())
            .withContext(`${width}`)
            .toEqual({ link: '56pxx56px', anchor: '56pxx56px' });
          expect(`${figure().width}x${figure().height}`)
            .withContext(`${width}`)
            .toBe('36pxx52px');

          fixture.destroy();
          TestBed.resetTestingModule();
        }
      });

      it('is 62px with a 40x57 figure from 1024px up, with no other change of look', async () => {
        for (const width of [1024, DESKTOP]) {
          viewportWidth = width;
          await create();

          expect(sizeService().size()).withContext(`${width}`).toBe(62);
          expect(box())
            .withContext(`${width}`)
            .toEqual({ link: '62pxx62px', anchor: '62pxx62px' });
          expect(`${figure().width}x${figure().height}`)
            .withContext(`${width}`)
            .toBe('40pxx57px');
          // Still only the figure: no disc, border or box shadow appears.
          const link = getComputedStyle(fabLink());
          expect(link.backgroundColor).toBe('rgba(0, 0, 0, 0)');
          expect(link.borderTopWidth).toBe('0px');
          expect(link.boxShadow).toBe('none');
          expect(link.filter).toContain('drop-shadow');

          fixture.destroy();
          TestBed.resetTestingModule();
        }
      });

      it('starts, snaps and opens its bubble with the 62px box on desktop', async () => {
        viewportWidth = DESKTOP;
        await create();

        // Default spot: same 16px offset, measured from the bigger box.
        expect(position()).toEqual({
          x: DESKTOP - 62 - VEX_FAB_DEFAULT_OFFSET_PX,
          y: HEIGHT - 62 - VEX_FAB_DEFAULT_OFFSET_PX,
        });

        // Flush with the right edge: x = innerWidth - 62 - 12, no 6px gap.
        dragTo({ x: 1100, y: 300 });
        tick(VEX_FAB_SETTLE_MS);
        expect(position()).toEqual({ x: DESKTOP - 62 - 12, y: 300 - 31 });
        expect(position().x).toBe(rightEdge(62));
        expect(storedPosition()).toEqual({
          x: DESKTOP - 62 - 12,
          y: 269,
          side: 'right',
        });

        // Flush with the left edge too.
        dragTo({ x: 200, y: 300 });
        tick(VEX_FAB_SETTLE_MS);
        expect(position()).toEqual({ x: VEX_FAB_EDGE_MARGIN_PX, y: 269 });

        // The bubble resolves against the 62px box and its tail moves in by
        // half the growth (3px) so it still points at the figure.
        dragTo({ x: 1100, y: 600 });
        tick(VEX_FAB_SETTLE_MS);
        tick(VEX_FAB_CYCLE_MIN_MS);
        playToGreeting();
        expect(bubble()).not.toBeNull();
        expect(live().classList).not.toContain('vex-fab__live--left');
        expect(getComputedStyle(live()).bottom).toBe('72px');
        expect(getComputedStyle(bubble()!, '::after').right).toBe('26.2px');
      });

      it('re-aligns to the same side with the new size when it crosses the breakpoint', async () => {
        viewportWidth = DESKTOP;
        await create();
        dragTo({ x: 1100, y: 300 });
        tick(VEX_FAB_SETTLE_MS);
        const stored = { x: DESKTOP - 62 - 12, y: 269, side: 'right' };
        expect(position()).toEqual({ x: stored.x, y: stored.y });
        expect(storedPosition()).toEqual(stored);

        // Desktop -> tablet: smaller box, still flush with the right edge.
        viewportWidth = 1000;
        window.dispatchEvent(new Event('resize'));
        render();
        expect(sizeService().size()).toBe(56);
        expect(box().link).toBe('56pxx56px');
        expect(position()).toEqual({ x: rightEdge(56), y: 269 });
        expect(live().classList).not.toContain('vex-fab__live--left');

        // Tablet -> desktop: bigger box, flush again instead of 6px over the
        // edge margin.
        viewportWidth = DESKTOP;
        window.dispatchEvent(new Event('resize'));
        render();
        expect(sizeService().size()).toBe(62);
        expect(position()).toEqual({ x: rightEdge(62), y: 269 });
        // A resize never rewrites the remembered spot; only a drag does.
        expect(storedPosition()).toEqual(stored);

        // Parked on the left it stays on the left across the cut.
        dragTo({ x: 200, y: 300 });
        tick(VEX_FAB_SETTLE_MS);
        viewportWidth = 900;
        window.dispatchEvent(new Event('orientationchange'));
        render();
        expect(position()).toEqual({ x: VEX_FAB_EDGE_MARGIN_PX, y: 269 });
        expect(live().classList).toContain('vex-fab__live--left');
        expect(storedPosition()).toEqual({
          x: VEX_FAB_EDGE_MARGIN_PX,
          y: 269,
          side: 'left',
        });
      });

      it('stays flush with its side when a phone rotates (390x844 -> 844x390)', async () => {
        const finger = { pointerId: 7, pointerType: 'touch' } as const;
        viewportWidth = 390;
        viewportHeight = 844;
        await create();
        dragTo({ x: 300, y: 600 }, finger);
        tick(VEX_FAB_SETTLE_MS);
        expect(position()).toEqual({ x: rightEdge(56), y: 572 });
        const stored = storedPosition();

        // Landscape: wider screen, still against the right edge (776, not
        // the 322 of portrait); the height is pulled inside.
        resizeTo(844, 390, 'orientationchange');
        expect(sizeService().size()).toBe(56);
        expect(position()).toEqual({ x: rightEdge(56), y: 390 - 56 - 12 });
        expect(live().classList).not.toContain('vex-fab__live--left');

        resizeTo(390, 844, 'orientationchange');
        expect(position()).toEqual({ x: rightEdge(56), y: 322 });
        // A rotation never rewrites the remembered spot; only a drag does.
        expect(storedPosition()).toEqual(stored);

        // Parked on the left it stays on the left.
        dragTo({ x: 60, y: 300 }, finger);
        tick(VEX_FAB_SETTLE_MS);
        resizeTo(844, 390, 'orientationchange');
        expect(position()).toEqual({ x: VEX_FAB_EDGE_MARGIN_PX, y: 272 });
        expect(live().classList).toContain('vex-fab__live--left');
      });

      it('stays flush with its side when the window is maximized (1280 -> 1920, same size)', async () => {
        viewportWidth = 1280;
        viewportHeight = 720;
        await create();
        dragTo({ x: 1100, y: 300 });
        tick(VEX_FAB_SETTLE_MS);
        expect(position()).toEqual({ x: 1280 - 62 - 12, y: 269 });

        resizeTo(1920, 1080);
        expect(sizeService().size()).toBe(62);
        expect(position()).toEqual({ x: 1920 - 62 - 12, y: 269 });
        expect(storedPosition()).toEqual({
          x: 1280 - 62 - 12,
          y: 269,
          side: 'right',
        });
      });

      it('keeps its side when the window widens across the desktop breakpoint (960 -> 1920)', async () => {
        viewportWidth = 960;
        viewportHeight = 720;
        await create();
        dragTo({ x: 800, y: 300 });
        tick(VEX_FAB_SETTLE_MS);
        expect(position()).toEqual({ x: 960 - 56 - 12, y: 272 });

        // 892 is left of the middle of 1920: the stored side wins, not the
        // old x against the new width.
        resizeTo(1920, 1080);
        expect(sizeService().size()).toBe(62);
        expect(position()).toEqual({ x: 1920 - 62 - 12, y: 272 });
        expect(live().classList).not.toContain('vex-fab__live--left');
      });

      it('follows the bottom-right corner on every resize while it was never dragged', async () => {
        const corner = (size: number): { x: number; y: number } => ({
          x: viewportWidth - size - VEX_FAB_DEFAULT_OFFSET_PX,
          y: viewportHeight - size - VEX_FAB_DEFAULT_OFFSET_PX,
        });
        viewportWidth = 1280;
        viewportHeight = 720;
        await create();
        expect(position()).toEqual(corner(62));

        resizeTo(1920, 1080);
        expect(position()).toEqual({ x: 1842, y: 1002 });
        expect(position()).toEqual(corner(62));

        resizeTo(390, 844, 'orientationchange');
        expect(position()).toEqual(corner(56));
        resizeTo(844, 390, 'orientationchange');
        expect(position()).toEqual(corner(56));

        expect(storedPosition()).toBeNull();
      });

      it('comes back flush with its side in a window wider than the one it was saved in', async () => {
        store({ x: 1280 - 62 - 12, y: 300, side: 'right' });
        viewportWidth = 1920;
        viewportHeight = 1080;
        await create();

        expect(position()).toEqual({ x: 1920 - 62 - 12, y: 300 });
      });
    });

    it('keeps the bubble side fixed while dragging and flips it once on landing', async () => {
      await create();

      grabAndMove({ x: 100, y: 100 });
      // Crossed both middles, but the side is frozen for the whole gesture.
      expect(live().classList).not.toContain('vex-fab__live--left');
      expect(live().classList).not.toContain('vex-fab__live--below');

      pointer('pointerup', 100, 100);
      tick(VEX_FAB_SETTLE_MS - 1);
      expect(live().classList).not.toContain('vex-fab__live--left');

      tick(1);
      expect(live().classList).toContain('vex-fab__live--left');
      expect(live().classList).toContain('vex-fab__live--below');
    });

    it('shakes once on landing, starting just before the glide ends', async () => {
      await create();
      const shake = (): boolean =>
        host
          .querySelector('.vex-fab__shake')!
          .classList.contains('vex-fab__shake--wobble');

      dragTo({ x: 300, y: 300 });
      tick(VEX_FAB_SETTLE_MS - VEX_FAB_WOBBLE_LEAD_MS - 1);
      await nextFrame();
      render();
      expect(shake()).toBeFalse();

      tick(1);
      await nextFrame();
      render();
      expect(shake()).toBeTrue();

      tick(VEX_FAB_WOBBLE_MS);
      expect(shake()).toBeFalse();
    });

    it('drops a running greeting as soon as it is dragged, back to frame 1', async () => {
      await create();
      tick(VEX_FAB_CYCLE_MIN_MS);
      playToGreeting();
      expect(bubble()).not.toBeNull();
      expect(isWaving()).toBeTrue();

      grabAndMove({ x: 300, y: 300 });

      expect(bubble()).toBeNull();
      expect(isWaving()).toBeFalse();
      expect(activeFrame()).toBe(0);
    });

    it('stops the frames mid-cycle when it is dragged', async () => {
      await create();
      tick(VEX_FAB_CYCLE_MIN_MS + VEX_FAB_FRAME_MS);
      expect(activeFrame()).toBe(1);

      grabAndMove({ x: 300, y: 300 });
      tick(VEX_FAB_FRAME_MS * VEX_FAB_GREETING_FRAME);

      expect(activeFrame()).toBe(0);
      expect(bubble()).toBeNull();
    });

    it('does not start a greeting while it is held in a drag or still gliding', async () => {
      await create();

      grabAndMove({ x: 300, y: 300 });
      tick(VEX_FAB_CYCLE_MIN_MS + VEX_FAB_FRAME_MS * VEX_FAB_GREETING_FRAME);
      expect(activeFrame()).toBe(0);
      expect(bubble()).toBeNull();

      pointer('pointerup', 300, 300);
      // The cycle waited a fresh while instead of waving under the finger.
      tick(
        VEX_FAB_CYCLE_MIN_MS - VEX_FAB_FRAME_MS * VEX_FAB_GREETING_FRAME - 1,
      );
      expect(activeFrame()).toBe(0);
      tick(1);
      playToGreeting();
      expect(bubble()).not.toBeNull();
    });

    it('closes a hanging drag when Vex opens, so the button can be dragged again', async () => {
      await create();
      const presence = TestBed.inject(VexPanelPresenceService);

      grabAndMove({ x: 300, y: 300 });
      presence.register();
      render();
      expect(isHidden()).toBeTrue();
      expect(component().gesture()).toBe('idle');
      expect(position().x).toBe(VEX_FAB_EDGE_MARGIN_PX);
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

    it('leaves no settle or landing-shake timer behind mid-glide', async () => {
      await create();
      dragTo({ x: 300, y: 300 });
      expect(component().settling()).toBeTrue();
      fixture.destroy();

      jasmine.clock().tick(VEX_FAB_SETTLE_MS * 2);
      expect(component().settling()).toBeTrue();
      expect(component().wobbling()).toBeFalse();
    });

    it('stops swallowing clicks once destroyed (listener removed)', async () => {
      const removed = spyOn(
        HTMLElement.prototype,
        'removeEventListener',
      ).and.callThrough();
      await create();
      fixture.destroy();

      expect(removed).toHaveBeenCalledWith(
        'click',
        jasmine.any(Function),
        true,
      );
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

  describe('what Vex is doing (QUI-1446)', () => {
    const show = (next: VexMood, extra: Partial<VexTurnActivity> = {}): void => {
      lead.set({
        conversation_id: 7,
        title: 'Ventas',
        stream_id: 's',
        status: 'running',
        ...extra,
      });
      tally.update((value) => ({ ...value, [next]: 1 }));
      mood.set(next);
      render();
    };
    const loadMoodFrames = (): void => {
      host
        .querySelectorAll('.vex-floating-avatar__frame')
        .forEach((img) => img.dispatchEvent(new Event('load')));
      render();
    };
    const statusText = (): string | undefined =>
      host.querySelector('[data-testid="vex-fab-status"]')?.textContent ??
      undefined;
    const byId = (id: string): HTMLElement =>
      host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

    it('works in a loop, says the step, and never greets meanwhile', async () => {
      await create();
      show('working', { progress: { step: 2, total: 5 } });
      expect(
        host.querySelectorAll('.vex-floating-avatar__frame').length,
      ).toBe(VEX_FAB_FRAMES.length + VEX_FAB_MOOD_FRAMES.length);
      // Until the drawing is downloaded Vex stays as it was, never blank.
      expect(activeFrame()).toBe(0);
      loadMoodFrames();

      const { intro, loop } = VEX_FAB_SCENES.working;
      const seen = [activeFrame()];
      const stays = [700, 600, 380, 380, 380, 380, 380, 380, 380, 380, 900];
      for (const ms of stays) {
        tick(ms - 1);
        expect(activeFrame()).toBe(seen[seen.length - 1]);
        tick(1);
        seen.push(activeFrame());
      }
      expect(seen).toEqual([...intro, ...loop, loop[0]]);
      expect(host.style.getPropertyValue('--vex-fab-crossfade')).toBe('120ms');
      expect(statusText()).toContain('Trabajando…');
      expect(statusText()).toContain('Paso 2 de 5');

      tick(VEX_FAB_CYCLE_MAX_MS);
      expect(bubble()).toBeNull();
    });

    it('stays on «¡Listo!» until it is touched, then goes back to normal', async () => {
      await create();
      show('ready', { status: 'done' });
      loadMoodFrames();
      const { intro } = VEX_FAB_SCENES.ready;
      [600, 450, 450, 900].forEach((ms, i) => {
        expect(activeFrame()).toBe(intro[i]);
        tick(ms);
      });
      tick(20_000);
      expect(activeFrame()).toBe(VEX_FAB_SCENES.ready.still);
      expect(statusText()).toContain('¡Listo!');
      expect(fabLink().getAttribute('aria-label')).toBe('Abrir Vex: ¡Listo!');

      target.set('/admin/vex/c/7');
      byId('vex-fab-status-open').click();
      await flush();
      expect(router.url).toBe('/admin/vex/c/7');
      mood.set(null);
      lead.set(null);
      target.set('/admin/vex');
      await navigate('/admin/dashboard');
      expect(activeFrame()).toBe(0);
      expect(statusText()).toBeUndefined();
    });

    it('a closed bubble comes back only with something new', async () => {
      await create();
      show('working', { progress: { step: 1, total: 3 } });
      byId('vex-fab-status-close').click();
      render();
      expect(statusText()).toBeUndefined();
      show('working', { progress: { step: 2, total: 3 } });
      expect(statusText()).toBeUndefined();
      tally.set({ working: 0, ready: 0, needs: 0, failed: 0 });
      show('failed', { status: 'failed' });
      expect(statusText()).toContain('No pude terminar');
    });

    it('with several tasks it counts them', async () => {
      await create();
      tally.set({ working: 2, ready: 1, needs: 0, failed: 0 });
      show('needs', { status: 'needs_approval', needs: 'answer' });
      expect(statusText()).toContain('Te necesito');
      expect(statusText()).toContain('1 te espera · 1 lista · 2 en curso');
    });

    it('asks for less motion: one fixed drawing', async () => {
      panelReading.set({ ...DEFAULT_READING_PREFERENCES, reduced_motion: true });
      try {
        await create();
        show('working');
        loadMoodFrames();
        for (let i = 0; i < 6; i++) {
          expect(activeFrame()).toBe(VEX_FAB_SCENES.working.still);
          tick(900);
        }
        expect(
          getComputedStyle(host.querySelector('.vex-fab__float')!)
            .animationName,
        ).toBe('none');
      } finally {
        panelReading.set(DEFAULT_READING_PREFERENCES);
      }
    });

    it('offers to quiet the voice, or to hear it when the browser blocks it', async () => {
      await create();
      expect(voice.attached).toBe(1);
      show('ready', { status: 'done' });
      blocked.set(true);
      render();
      byId('vex-fab-listen').click();
      speaking.set(true);
      render();
      byId('vex-fab-mute').click();
      render();
      expect(byId('vex-fab-listen')).toBeNull();
      expect(byId('vex-fab-mute')).toBeNull();
      // With Vex open nothing is said from outside.
      await navigate('/admin/vex');
      expect(voice.attached).toBe(0);
    });

    it('grows at once with the chosen size, touch area included, inside the screen', async () => {
      await create();
      const before = byId('vex-floating-avatar').offsetWidth;
      preferences.set({
        ...DEFAULT_VEX_PREFERENCES,
        size_desktop: 'xlarge',
        size_mobile: 'xlarge',
      });
      render();
      const { offsetWidth } = byId('vex-floating-avatar');
      expect(offsetWidth).toBeGreaterThan(before * 1.7);
      expect(position().x + offsetWidth).toBeLessThanOrEqual(window.innerWidth);
      expect(position().y + offsetWidth).toBeLessThanOrEqual(
        window.innerHeight,
      );
    });

    it('sits on top of a payment bar, also at the biggest size, and goes back', async () => {
      spyOnProperty(window, 'innerWidth', 'get').and.returnValue(360);
      spyOnProperty(window, 'innerHeight', 'get').and.returnValue(740);
      preferences.set({
        ...DEFAULT_VEX_PREFERENCES,
        size_desktop: 'xlarge',
        size_mobile: 'xlarge',
      });
      await create();
      const resting = position();
      const barResized = async (): Promise<void> => {
        await nextFrame();
        await nextFrame();
        render();
      };

      let page = TestBed.createComponent(PageWithPaymentBar);
      page.detectChanges();
      await barResized();
      const size = byId('vex-floating-avatar').offsetWidth;
      expect(position().y + size).toBeLessThanOrEqual(740 - 69);
      expect(position().x).toBe(resting.x);
      page.destroy();
      render();
      expect(position()).toEqual(resting);

      // Dragged down there before: its height comes back too.
      dragTo({ x: 40, y: 700 });
      tick(VEX_FAB_SETTLE_MS);
      const parked = position();
      page = TestBed.createComponent(PageWithPaymentBar);
      page.detectChanges();
      await barResized();
      expect(position().y + size).toBeLessThanOrEqual(740 - 69);
      // A bar the breakpoint hides takes no room.
      page.nativeElement.firstElementChild.style.display = 'none';
      await barResized();
      expect(position()).toEqual(parked);
      page.destroy();
    });

    it('a tablet lying down keeps the size chosen for phone and tablet', async () => {
      spyOnProperty(window, 'innerWidth', 'get').and.returnValue(1180);
      const real = window.matchMedia.bind(window);
      const touch = spyOn(window, 'matchMedia').and.callFake((query) =>
        real(query === '(pointer: coarse)' ? 'all' : query),
      );
      preferences.set({ ...DEFAULT_VEX_PREFERENCES, size_mobile: 'xlarge' });
      await create();
      const onTablet = byId('vex-floating-avatar').offsetWidth;
      touch.and.callFake((query) =>
        real(query === '(pointer: coarse)' ? 'not all' : query),
      );
      window.dispatchEvent(new Event('resize'));
      render();
      expect(onTablet).toBeGreaterThan(
        byId('vex-floating-avatar').offsetWidth * 1.7,
      );
    });
  });
});
