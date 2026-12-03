import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  PLATFORM_ID,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import { IconComponent } from '../icon/icon.component';
import { VexPanelPresenceService } from './vex-panel-presence.service';
import {
  VEX_FAB_BUBBLE_MS,
  VEX_FAB_CROSSFADE_MS,
  VEX_FAB_FRAMES,
  VEX_FAB_FRAME_MS,
  VEX_FAB_GREETINGS,
  VEX_FAB_GREETING_FRAME,
  VEX_FAB_ROUTE,
  nextVexFabCycleDelay,
  pickVexFabGreeting,
} from './vex-floating-avatar.constants';

/** True for `/admin/vex` and its children, not for look-alikes like `/admin/vexx`. */
export function isVexRoute(url: string): boolean {
  return (
    url === VEX_FAB_ROUTE ||
    url.startsWith(`${VEX_FAB_ROUTE}/`) ||
    url.startsWith(`${VEX_FAB_ROUTE}?`) ||
    url.startsWith(`${VEX_FAB_ROUTE}#`)
  );
}

/**
 * Floating Vex button for the store admin (agentes-admin S3).
 *
 * Still not a chat: tapping it is a plain navigation to `/admin/vex`. The
 * layout mounts it only when the store turned on `vex.floating_avatar` while
 * Vex itself is on, and only for owner/admin.
 *
 * Vex floats gently all the time. Every 5–10 minutes (random, recomputed per
 * cycle) it plays frames 1 → 5 → greeting with a crossfade, bounces when it
 * waves and shows a bubble with a short help line; the bubble closes by itself,
 * can be closed by hand and opens Vex when tapped. Then it crossfades back to
 * frame 1. While Vex is open (its view or an embedded Vex panel) the button
 * fades out and no cycle runs; with the tab hidden the wait is paused.
 *
 * The header avatar (`assets/vex/vexicon*`) is a different asset on purpose.
 */
@Component({
  selector: 'app-vex-floating-avatar',
  standalone: true,
  imports: [RouterLink, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '[style.--vex-fab-crossfade]': "crossfadeMs + 'ms'",
    '[class.vex-fab--hidden]': 'vexOpen()',
    '[attr.aria-hidden]': "vexOpen() ? 'true' : null",
    '[attr.inert]': "vexOpen() ? '' : null",
    'data-testid': 'vex-fab',
  },
  template: `
    <div class="vex-fab__live" aria-live="polite">
      @if (greeting(); as text) {
        <div class="vex-fab__bubble" data-testid="vex-fab-bubble">
          <button
            type="button"
            class="vex-fab__bubble-text"
            data-testid="vex-fab-bubble-open"
            (click)="openVexFromBubble()"
          >
            {{ text }}
          </button>
          <button
            type="button"
            class="vex-fab__bubble-close"
            aria-label="Cerrar mensaje de Vex"
            title="Cerrar"
            data-testid="vex-fab-bubble-close"
            (click)="closeBubble()"
          >
            <app-icon name="x" [size]="14" />
          </button>
        </div>
      }
    </div>

    <!-- Three layers so the motions never fight: float (always), wave
         (greeting bounce) and the link itself (hover lift). -->
    <div class="vex-fab__float">
      <div
        class="vex-fab__wave"
        [class.vex-fab__wave--greeting]="greeting() !== null"
        data-testid="vex-fab-wave"
      >
        <a
          [routerLink]="vexRoute"
          class="vex-floating-avatar"
          aria-label="Abrir Vex"
          title="Abrir Vex"
          data-testid="vex-floating-avatar"
        >
          <span class="vex-floating-avatar__figure">
            @for (src of frames; track src; let i = $index) {
              <img
                class="vex-floating-avatar__frame"
                [class.vex-floating-avatar__frame--active]="i === frame()"
                [src]="src"
                alt=""
                width="39"
                height="56"
                decoding="async"
                [attr.fetchpriority]="i === 0 ? null : 'low'"
                [attr.data-frame]="i"
              />
            }
          </span>
        </a>
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        position: fixed;
        right: max(1rem, env(safe-area-inset-right));
        bottom: max(1rem, env(safe-area-inset-bottom));
        z-index: 40;
        opacity: 1;
        visibility: visible;
        transition:
          opacity 300ms ease,
          visibility 0s linear 0s;
      }
      /* Vex is open: fade out, then drop out of hit-testing, focus order and
         the accessibility tree (visibility flips once the fade is done). */
      :host(.vex-fab--hidden) {
        opacity: 0;
        visibility: hidden;
        pointer-events: none;
        transition:
          opacity 300ms ease,
          visibility 0s linear 300ms;
      }

      .vex-fab__float {
        animation: vex-fab-float 3.6s ease-in-out infinite;
        will-change: transform;
      }
      @keyframes vex-fab-float {
        0%,
        100% {
          transform: translateY(0);
        }
        50% {
          transform: translateY(-4px);
        }
      }

      .vex-fab__wave {
        transform-origin: 50% 100%;
      }
      .vex-fab__wave--greeting {
        animation: vex-fab-wave 650ms ease-out;
      }
      @keyframes vex-fab-wave {
        0% {
          transform: none;
        }
        25% {
          transform: translateY(-7px) rotate(-7deg);
        }
        50% {
          transform: translateY(0) rotate(5deg);
        }
        70% {
          transform: translateY(-3px) rotate(-3deg);
        }
        85% {
          transform: translateY(0) rotate(1.5deg);
        }
        100% {
          transform: none;
        }
      }

      .vex-floating-avatar {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 3.5rem;
        height: 3.5rem;
        border-radius: 9999px;
        background: var(--color-surface);
        border: 1px solid var(--color-border);
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.16);
        transition:
          transform 0.15s ease,
          box-shadow 0.15s ease;
      }
      .vex-floating-avatar:hover {
        transform: translateY(-2px);
        box-shadow: 0 10px 24px rgba(0, 0, 0, 0.2);
      }
      .vex-floating-avatar:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 3px;
      }
      /* Every frame is stacked in the same box and already in the DOM, so all
         six are downloaded up front and a frame change is only an opacity
         crossfade: no request, no blink. */
      .vex-floating-avatar__figure {
        position: relative;
        display: block;
        width: 2.27rem;
        height: 3.25rem;
      }
      .vex-floating-avatar__frame {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        opacity: 0;
        transition: opacity var(--vex-fab-crossfade, 300ms) ease-in-out;
      }
      .vex-floating-avatar__frame--active {
        opacity: 1;
      }

      /* Bubble: outside the floating layer so it stays still. It grows
         leftward and upward from the button's right edge, which already sits
         inside the safe area, so it never leaves the viewport; the width cap
         (same as the old Vexi hint) keeps it on narrow phones. */
      .vex-fab__live {
        position: absolute;
        right: 0;
        bottom: calc(100% + 10px);
      }
      .vex-fab__bubble {
        position: relative;
        display: flex;
        align-items: flex-start;
        gap: 0.25rem;
        width: max-content;
        max-width: min(240px, calc(100vw - 24px));
        padding: 0.5rem 0.25rem 0.5rem 0.75rem;
        border-radius: 0.75rem;
        background: rgb(0 0 0 / 0.82);
        color: #fff;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
        animation: vex-fab-bubble-in 220ms ease-out;
      }
      .vex-fab__bubble::after {
        content: '';
        position: absolute;
        right: 1.45rem;
        top: 100%;
        border: 6px solid transparent;
        border-top-color: rgb(0 0 0 / 0.82);
      }
      .vex-fab__bubble-text {
        flex: 1;
        min-width: 0;
        padding: 0.125rem 0;
        border: 0;
        background: none;
        color: inherit;
        font: inherit;
        font-size: 0.8rem;
        line-height: 1.35;
        text-align: left;
        cursor: pointer;
      }
      .vex-fab__bubble-close {
        display: inline-flex;
        flex-shrink: 0;
        align-items: center;
        justify-content: center;
        width: 1.75rem;
        height: 1.75rem;
        margin: -0.25rem 0;
        border: 0;
        border-radius: 9999px;
        background: none;
        color: inherit;
        opacity: 0.8;
        cursor: pointer;
      }
      .vex-fab__bubble-close:hover {
        opacity: 1;
        background: rgb(255 255 255 / 0.12);
      }
      .vex-fab__bubble-text:focus-visible,
      .vex-fab__bubble-close:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 2px;
      }
      @keyframes vex-fab-bubble-in {
        from {
          opacity: 0;
          transform: translateY(4px);
        }
        to {
          opacity: 1;
          transform: none;
        }
      }
    `,
  ],
})
export class VexFloatingAvatarComponent {
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly panelPresence = inject(VexPanelPresenceService);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly vexRoute = VEX_FAB_ROUTE;
  readonly crossfadeMs = VEX_FAB_CROSSFADE_MS;
  readonly frames = VEX_FAB_FRAMES;

  /** Index of the visible frame in `VEX_FAB_FRAMES`; 0 is the resting pose. */
  readonly frame = signal(0);

  private readonly greetingIndex = signal<number | null>(null);

  /** Line shown in the bubble, or `null` while there is no bubble. */
  readonly greeting = computed(() => {
    const index = this.greetingIndex();
    return index === null ? null : VEX_FAB_GREETINGS[index];
  });

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
    ),
    { initialValue: this.router.url },
  );

  /** Vex is on screen (its view or an embedded panel): the button hides. */
  readonly vexOpen = computed(
    () => isVexRoute(this.url()) || this.panelPresence.anyOpen(),
  );

  private cycleTimer: ReturnType<typeof setTimeout> | null = null;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private bubbleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Epoch ms when the armed cycle fires. */
  private cycleDueAt = 0;
  /** Wait left before the next cycle; kept while the tab is hidden. */
  private cycleRemaining = 0;
  private lastGreetingIndex = -1;
  private playing = false;

  constructor() {
    if (!this.isBrowser) return;

    const onVisibilityChange = (): void => this.handleVisibilityChange();
    this.document.addEventListener('visibilitychange', onVisibilityChange);

    // Opening Vex stops any cycle and the wait; closing it starts a fresh
    // random wait. The first run (Vex closed) arms the first greeting.
    effect(() => {
      const open = this.vexOpen();
      untracked(() => {
        if (open) {
          this.stopPlayback();
          this.clearCycleTimer();
        } else {
          this.armCycle(nextVexFabCycleDelay());
        }
      });
    });

    this.destroyRef.onDestroy(() => {
      this.document.removeEventListener(
        'visibilitychange',
        onVisibilityChange,
      );
      this.clearCycleTimer();
      this.clearPlaybackTimers();
    });
  }

  /** Close button: dismisses the bubble and goes back to frame 1. */
  closeBubble(): void {
    this.endCycle();
  }

  /** Tapping the bubble opens Vex, same destination as the button. */
  openVexFromBubble(): void {
    this.endCycle();
    void this.router.navigateByUrl(VEX_FAB_ROUTE);
  }

  // ── Scheduling ──────────────────────────────────────────────────────────

  /**
   * Arms the wait before the next cycle. With the tab hidden the wait is only
   * stored; `handleVisibilityChange` arms it when the tab comes back.
   */
  private armCycle(delay: number): void {
    this.clearCycleTimer();
    this.cycleRemaining = delay;
    if (this.document.hidden) return;

    this.cycleDueAt = Date.now() + delay;
    this.cycleTimer = setTimeout(() => {
      this.cycleTimer = null;
      this.startCycle();
    }, delay);
  }

  private handleVisibilityChange(): void {
    if (this.document.hidden) {
      if (this.cycleTimer !== null) {
        this.cycleRemaining = Math.max(0, this.cycleDueAt - Date.now());
        this.clearCycleTimer();
      }
      // Nobody can see a greeting in a hidden tab: drop it and wait again.
      if (this.playing) this.endCycle();
      return;
    }

    if (this.cycleTimer === null && !this.playing && !this.vexOpen()) {
      this.armCycle(this.cycleRemaining);
    }
  }

  // ── Cycle ───────────────────────────────────────────────────────────────

  private startCycle(): void {
    if (this.vexOpen()) return;
    if (this.document.hidden) {
      this.armCycle(nextVexFabCycleDelay());
      return;
    }
    this.playing = true;
    this.frame.set(0);
    this.advanceFrame();
  }

  private advanceFrame(): void {
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      const next = this.frame() + 1;
      this.frame.set(next);
      if (next >= VEX_FAB_GREETING_FRAME) {
        this.showGreeting();
      } else {
        this.advanceFrame();
      }
    }, VEX_FAB_FRAME_MS);
  }

  private showGreeting(): void {
    const index = pickVexFabGreeting(this.lastGreetingIndex);
    this.lastGreetingIndex = index;
    this.greetingIndex.set(index);
    this.bubbleTimer = setTimeout(() => {
      this.bubbleTimer = null;
      this.endCycle();
    }, VEX_FAB_BUBBLE_MS);
  }

  /** Back to frame 1 (crossfaded), no bubble, next cycle armed. */
  private endCycle(): void {
    this.stopPlayback();
    if (!this.vexOpen()) this.armCycle(nextVexFabCycleDelay());
  }

  /** Back to frame 1 with no bubble; does not schedule anything. */
  private stopPlayback(): void {
    this.clearPlaybackTimers();
    this.greetingIndex.set(null);
    this.frame.set(0);
    this.playing = false;
  }

  private clearCycleTimer(): void {
    if (this.cycleTimer === null) return;
    clearTimeout(this.cycleTimer);
    this.cycleTimer = null;
  }

  private clearPlaybackTimers(): void {
    if (this.frameTimer !== null) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
    if (this.bubbleTimer !== null) {
      clearTimeout(this.bubbleTimer);
      this.bubbleTimer = null;
    }
  }
}
