import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  PLATFORM_ID,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import {
  VexMood,
  VexTurnActivityService,
} from '../../../core/services/vex-turn-activity.service';
import { VexVoiceAnnouncerService } from '../../../core/services/vex-voice-announcer.service';
import { panelReading } from '../../utils/panel-reading.util';
import { IconComponent } from '../icon/icon.component';
import { VexPanelPresenceService } from './vex-panel-presence.service';
import {
  VexFabPosition,
  VexFabPositionService,
} from './vex-fab-position.service';
import {
  VEX_FAB_BUBBLE_MS,
  VEX_FAB_CROSSFADE_MS,
  VEX_FAB_DRAG_THRESHOLD_PX,
  VEX_FAB_FRAMES,
  VEX_FAB_FRAME_MS,
  VEX_FAB_GREETINGS,
  VEX_FAB_GREETING_FRAME,
  VEX_FAB_MOOD_FRAMES,
  VEX_FAB_MOOD_CROSSFADE_MS,
  VEX_FAB_MOOD_TITLES,
  VEX_FAB_ROUTE,
  VEX_FAB_SCENES,
  VEX_FAB_SETTLE_MS,
  VEX_FAB_WOBBLE_LEAD_MS,
  VEX_FAB_WOBBLE_MS,
  nextVexFabCycleDelay,
  pickVexFabGreeting,
  vexFabMoodFrameMs,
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
 * Gesture the pointer has committed to (the Vexi dock's machine without its
 * long-press voice mode). `pending` is the window right after pointerdown, when
 * it is not yet known whether the user is tapping or dragging.
 */
type VexFabGesture = 'idle' | 'pending' | 'drag';

/**
 * Floating Vex button for the store admin (agentes-admin S3).
 *
 * Still not a chat: tapping it is a plain navigation to Vex, straight to the
 * chat that waits for the person when there is one. The
 * layout mounts it only when the store turned on `vex.floating_avatar` while
 * Vex itself is on, and only for owner/admin.
 *
 * Vex floats gently all the time. Every 5–10 minutes (random, recomputed per
 * cycle) it plays frames 1 → 5 → greeting with a crossfade, bounces when it
 * waves and shows a bubble with a short help line; the bubble closes by itself,
 * can be closed by hand (or with Escape), waits while it is hovered or
 * focused and opens Vex when tapped. Then it crossfades back to
 * frame 1. While Vex is open (its view or an embedded Vex panel) the button
 * fades out and no cycle runs; with the tab hidden the wait is paused.
 *
 * It can be dragged anywhere with the mouse or a finger, exactly like the old
 * Vexi dock: past 8px of travel a press becomes a drag (and no longer opens
 * Vex), on release it glides to the nearest side and the spot is remembered.
 * It never floats mid-screen: after a resize, a rotation or the next visit it
 * is put back against the side it parked on (`VexFabPositionService`). No
 * greeting or bounce runs while it is being moved.
 *
 * QUI-1446: while Vex works on something the person left, the figure works too
 * and a bubble says so; when it ends it stays on the outcome until touched. No
 * greeting runs then. Who asked for less motion sees one fixed drawing.
 *
 * The header avatar (`assets/vex/vexicon*`) is a different asset on purpose.
 */
@Component({
  selector: 'app-vex-floating-avatar',
  standalone: true,
  imports: [RouterLink, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:resize)': 'onViewportChange()',
    '(window:orientationchange)': 'onViewportChange()',
    '[style.--vex-fab-crossfade]': "crossfadeMs() + 'ms'",
    '[style.--vex-fab-size]': 'sizeVar()',
    '[style.--vex-fab-figure-width]': 'figureWidthVar()',
    '[style.--vex-fab-figure-height]': 'figureHeightVar()',
    '[style.--vex-fab-text]': 'textScale()',
    '[class.vex-fab--still]': 'still()',
    '[class.vex-fab--hidden]': 'vexOpen()',
    '[attr.aria-hidden]': "vexOpen() ? 'true' : null",
    '[attr.inert]': "vexOpen() ? '' : null",
    'data-testid': 'vex-fab',
  },
  template: `
    <!-- Only the line is announced: the live region is persistent (so screen
         readers pick up the change) and does not hold the close button. -->
    <span
      class="vex-fab__sr-only"
      aria-live="polite"
      data-testid="vex-fab-announce"
      >{{ greeting() ?? status()?.title ?? '' }}</span
    >

    <!-- The anchor carries the position (drag + settle glide), like the Vexi
         dock's anchor: the bubble travels with the button and opens toward
         the inside of the screen from whichever side it parked on. -->
    <div
      #anchor
      class="vex-fab__anchor"
      [class.vex-fab__anchor--settling]="settling()"
      [style.transform]="transform()"
      data-testid="vex-fab-anchor"
    >
      <div
        class="vex-fab__live"
        [class.vex-fab__live--left]="anchoredLeft()"
        [class.vex-fab__live--below]="anchoredTop()"
        data-testid="vex-fab-live"
      >
        @if (greeting(); as text) {
          <div
            #bubble
            class="vex-fab__bubble"
            data-testid="vex-fab-bubble"
            (keydown.escape)="closeBubble()"
            (mouseenter)="onBubbleHover(true)"
            (mouseleave)="onBubbleHover(false)"
            (focusin)="onBubbleFocusIn()"
            (focusout)="onBubbleFocusOut($event)"
          >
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
        } @else if (shownStatus(); as status) {
          <div
            #bubble
            class="vex-fab__bubble"
            data-testid="vex-fab-status"
            (keydown.escape)="closeStatus()"
          >
            <div class="vex-fab__status">
              <button
                type="button"
                class="vex-fab__bubble-text"
                data-testid="vex-fab-status-open"
                (click)="openVex()"
              >
                <strong class="vex-fab__status-title">{{ status.title }}</strong>
                @if (status.detail) {
                  <span class="vex-fab__status-detail">{{ status.detail }}</span>
                }
              </button>
              @if (voice.speaking()) {
                <button
                  type="button"
                  class="vex-fab__status-voice"
                  data-testid="vex-fab-mute"
                  (click)="voice.mute()"
                >
                  <app-icon name="volume-x" [size]="14" />
                  Callar
                </button>
              } @else if (voice.blocked()) {
                <button
                  type="button"
                  class="vex-fab__status-voice"
                  data-testid="vex-fab-listen"
                  (click)="voice.listen()"
                >
                  <app-icon name="volume-2" [size]="14" />
                  Toca para escuchar
                </button>
              }
            </div>
            <button
              type="button"
              class="vex-fab__bubble-close"
              aria-label="Cerrar mensaje de Vex"
              title="Cerrar"
              data-testid="vex-fab-status-close"
              (click)="closeStatus()"
            >
              <app-icon name="x" [size]="14" />
            </button>
          </div>
        }
      </div>

      <!-- Four layers so the motions never fight: landing shake (after a
           drag), float (always), wave (greeting bounce) and the link itself
           (hover lift). The position lives on the anchor above, never here. -->
      <div class="vex-fab__shake" [class.vex-fab__shake--wobble]="wobbling()">
        <div class="vex-fab__float">
          <div
            class="vex-fab__wave"
            [class.vex-fab__wave--greeting]="greeting() !== null"
            data-testid="vex-fab-wave"
          >
            <a
              #link
              [routerLink]="vexRoute()"
              class="vex-floating-avatar"
              [class.vex-floating-avatar--dragging]="gesture() === 'drag'"
              [attr.aria-label]="linkLabel()"
              [title]="linkLabel()"
              draggable="false"
              data-testid="vex-floating-avatar"
              (pointerdown)="onPointerDown($event)"
              (pointermove)="onPointerMove($event)"
              (pointerup)="onPointerUp($event)"
              (pointercancel)="onPointerCancel($event)"
              (lostpointercapture)="abortGesture()"
              (contextmenu)="onContextMenu($event)"
              (dragstart)="$event.preventDefault()"
              (keydown)="onLinkKeydown()"
            >
              <span class="vex-floating-avatar__figure">
                @for (src of frames(); track src; let i = $index) {
                  <img
                    class="vex-floating-avatar__frame"
                    [class.vex-floating-avatar__frame--active]="i === frame()"
                    [class.vex-floating-avatar__frame--prev]="i === prevFrame()"
                    [src]="src"
                    alt=""
                    width="36"
                    height="52"
                    draggable="false"
                    decoding="async"
                    [attr.fetchpriority]="i === 0 ? null : 'low'"
                    [attr.data-frame]="i"
                    (load)="onFrameLoad(i)"
                  />
                }
              </span>
            </a>
          </div>
        </div>
      </div>
    </div>
  `,
  styles: [
    `
      /* The host is a 0x0 fixed anchor at the top-left corner (same as the
         Vexi dock); the child carries the size and the transform, so the
         button never participates in page layout. */
      :host {
        position: fixed;
        top: 0;
        left: 0;
        width: 0;
        height: 0;
        z-index: 40;
        opacity: 1;
        visibility: visible;
        transition:
          opacity 300ms ease,
          visibility 0s linear 0s;
        transition-duration: 300ms, 0s !important;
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
        transition-duration: 300ms, 0s !important;
      }

      /* Each timing here is pinned with !important so the global
         reduced-motion rule in styles.scss does not turn it into a flicker;
         who asked for less motion gets vex-fab--still, a fixed drawing. */
      :host(.vex-fab--still) .vex-fab__float,
      :host(.vex-fab--still) .vex-fab__wave,
      :host(.vex-fab--still) .vex-fab__shake,
      :host(.vex-fab--still) .vex-fab__live .vex-fab__bubble {
        animation: none !important;
      }
      :host(.vex-fab--still) .vex-fab__anchor,
      :host(.vex-fab--still) .vex-floating-avatar,
      :host(.vex-fab--still) .vex-floating-avatar__frame {
        transition: none !important;
      }
      .vex-fab__sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        padding: 0;
        margin: -1px;
        overflow: hidden;
        clip: rect(0, 0, 0, 0);
        white-space: nowrap;
        border: 0;
      }

      /* Carries the position: translate3d(x, y) from VexFabPositionService.
         Sized like the button so the bubble keeps resolving against the same
         box. Every size below reads the custom properties the host publishes
         from VexFabPositionService (vexFabSizeFor / vexFabFigureFor): no media
         query here, so the painted box can never differ from the one the
         position is clamped and snapped with. The fallbacks are the phone and
         tablet size, only for the frame before the viewport is measured. */
      .vex-fab__anchor {
        position: absolute;
        top: 0;
        left: 0;
        width: var(--vex-fab-size, 3.5rem);
        height: var(--vex-fab-size, 3.5rem);
        /* The host is 0px wide: a page-wide max-width:100% (the old orders
           stylesheet leaks one) would flatten Vex and its bubble. */
        max-width: none;
        will-change: transform;
      }
      /* Only while gliding back to a side after a drag. Never permanent: the
         drag writes this same transform on every pointermove and a standing
         transition would make the button trail the finger. Keep in sync with
         VEX_FAB_SETTLE_MS. Pinned like every other Vex motion. */
      .vex-fab__anchor--settling {
        transition: transform 300ms cubic-bezier(0.22, 1, 0.36, 1);
        transition-duration: 300ms !important;
      }

      /* Landing shake, on its own layer so it never replaces the float or
         the greeting bounce. Horizontal and smaller than the edge margin, so
         it never crosses the edge the button is landing against. Keep in sync
         with VEX_FAB_WOBBLE_MS. */
      .vex-fab__shake--wobble {
        animation: vex-fab-wobble 200ms ease-in-out;
        animation-duration: 200ms !important;
        animation-iteration-count: 1 !important;
      }
      @keyframes vex-fab-wobble {
        0%,
        100% {
          transform: translateX(0);
        }
        25% {
          transform: translateX(-5px);
        }
        55% {
          transform: translateX(4px);
        }
        80% {
          transform: translateX(-2px);
        }
      }

      .vex-fab__float {
        animation: vex-fab-float 3.6s ease-in-out infinite;
        animation-duration: 3.6s !important;
        animation-iteration-count: infinite !important;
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
        animation-duration: 650ms !important;
        animation-iteration-count: 1 !important;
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

      /* No disc behind Vex: the button is transparent and only the figure
         shows (the WebP frames carry their own alpha). The box stays
         as the tap target and as the shape of the keyboard focus ring; a
         soft drop-shadow that follows the figure's outline (never a box)
         keeps it readable on light and dark backgrounds. */
      .vex-floating-avatar {
        display: flex;
        align-items: center;
        justify-content: center;
        width: var(--vex-fab-size, 3.5rem);
        height: var(--vex-fab-size, 3.5rem);
        border-radius: 0.75rem;
        background: transparent;
        border: 0;
        box-shadow: none;
        filter: drop-shadow(0 2px 4px rgba(0, 0, 0, 0.18));
        transition:
          transform 0.15s ease,
          filter 0.15s ease;
        transition-duration: 0.15s, 0.15s !important;
        cursor: grab;
        /* Required for dragging with a finger: without it the browser claims
           the pointer stream to scroll the page and pointermove stops. */
        touch-action: none;
        user-select: none;
        -webkit-user-select: none;
        /* iOS would open the link callout on a long press mid-drag. */
        -webkit-touch-callout: none;
        -webkit-tap-highlight-color: transparent;
      }
      .vex-floating-avatar--dragging {
        cursor: grabbing;
      }
      .vex-floating-avatar:hover {
        transform: translateY(-2px);
        filter: drop-shadow(0 4px 6px rgba(0, 0, 0, 0.22));
      }
      .vex-floating-avatar:focus-visible {
        outline: 2px solid var(--color-primary);
        outline-offset: 3px;
      }
      /* Every frame is stacked in the same box and already in the DOM, so all
         six are downloaded up front and a frame change is only an opacity
         crossfade: no request, no blink. The previous frame stays fully
         opaque underneath while the new one fades in on top, and only then
         fades out itself, so the figure is never see-through mid-change. */
      .vex-floating-avatar__figure {
        position: relative;
        display: block;
        width: var(--vex-fab-figure-width, 2.25rem);
        height: var(--vex-fab-figure-height, 3.25rem);
      }
      .vex-floating-avatar__frame {
        position: absolute;
        inset: 0;
        z-index: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        opacity: 0;
        transition: opacity var(--vex-fab-crossfade, 300ms) ease-in-out;
        transition-duration: var(--vex-fab-crossfade, 300ms) !important;
      }
      .vex-floating-avatar__frame--prev {
        z-index: 1;
        opacity: 1;
      }
      .vex-floating-avatar__frame--active {
        z-index: 2;
        opacity: 1;
      }

      /* Bubble: outside the floating layer so it stays still, but inside the
         anchor so it travels with the button. Same placement rules as the old
         Vexi hint: it grows inward from the side the button parked on (left
         from the right side, right from the left side) and downward when the
         button sits on the upper half, so it never leaves the viewport; the
         width cap keeps it on narrow phones. */
      .vex-fab__live {
        position: absolute;
        right: 0;
        bottom: calc(100% + 10px);
        max-width: none;
      }
      .vex-fab__live--left {
        right: auto;
        left: 0;
      }
      .vex-fab__live--below {
        bottom: auto;
        top: calc(100% + 10px);
      }
      .vex-fab__bubble {
        position: relative;
        display: flex;
        align-items: flex-start;
        gap: 0.25rem;
        width: max-content;
        max-width: min(
          calc(240px * var(--vex-fab-text, 1)),
          calc(100vw - 24px)
        );
        padding: 0.5rem 0.25rem 0.5rem 0.75rem;
        border-radius: 0.75rem;
        background: rgb(0 0 0 / 0.82);
        color: #fff;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
        animation: vex-fab-bubble-in 220ms ease-out;
        animation-duration: 220ms !important;
        animation-iteration-count: 1 !important;
      }
      /* The tail sits 1.45rem in on the 3.5rem box; on a bigger box it moves
         in by half the difference so it keeps pointing at the same spot of
         the figure. */
      .vex-fab__bubble::after {
        content: '';
        position: absolute;
        right: calc(1.45rem + (var(--vex-fab-size, 3.5rem) - 3.5rem) / 2);
        top: 100%;
        border: 6px solid transparent;
        border-top-color: rgb(0 0 0 / 0.82);
      }
      /* The tail keeps pointing at Vex from whichever side the bubble opens. */
      .vex-fab__live--left .vex-fab__bubble::after {
        right: auto;
        left: calc(1.45rem + (var(--vex-fab-size, 3.5rem) - 3.5rem) / 2);
      }
      .vex-fab__live--below .vex-fab__bubble::after {
        top: auto;
        bottom: 100%;
        border-top-color: transparent;
        border-bottom-color: rgb(0 0 0 / 0.82);
      }
      .vex-fab__live--below .vex-fab__bubble {
        animation-name: vex-fab-bubble-in-below;
      }
      .vex-fab__bubble-text {
        flex: 1;
        min-width: 0;
        padding: 0.125rem 0;
        border: 0;
        background: none;
        color: inherit;
        font: inherit;
        font-size: calc(0.8rem * var(--vex-fab-text, 1));
        line-height: 1.35;
        text-align: left;
        cursor: pointer;
      }
      .vex-fab__status {
        flex: 1;
        min-width: 0;
      }
      .vex-fab__status-title,
      .vex-fab__status-detail {
        display: block;
      }
      .vex-fab__status-detail {
        opacity: 0.85;
      }
      .vex-fab__status-voice {
        display: inline-flex;
        align-items: center;
        gap: 0.375rem;
        min-height: 2.75rem;
        margin-top: 0.25rem;
        padding: 0 0.75rem;
        border: 0;
        border-radius: 0.5rem;
        background: rgb(255 255 255 / 0.16);
        color: inherit;
        font: inherit;
        font-size: calc(0.8rem * var(--vex-fab-text, 1));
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
      .vex-fab__status-voice:focus-visible,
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
      @keyframes vex-fab-bubble-in-below {
        from {
          opacity: 0;
          transform: translateY(-4px);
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
  private readonly positionService = inject(VexFabPositionService);
  private readonly hostRef = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  /** Same destination as the header button: the chat waiting, or Vex itself. */
  private readonly activity = inject(VexTurnActivityService);
  readonly vexRoute = this.activity.target;
  readonly voice = inject(VexVoiceAnnouncerService);
  readonly crossfadeMs = computed(() =>
    this.activity.mood() ? VEX_FAB_MOOD_CROSSFADE_MS : VEX_FAB_CROSSFADE_MS,
  );

  /** The drawings of the moods are only downloaded once one is needed. */
  private readonly moodSeen = signal(false);
  readonly frames = computed(() =>
    this.moodSeen()
      ? [...VEX_FAB_FRAMES, ...VEX_FAB_MOOD_FRAMES]
      : VEX_FAB_FRAMES,
  );

  /**
   * Painted size of the box and of the figure, published as custom properties
   * on the host. They come from the same signals the position is clamped and
   * snapped with, so the styles carry no breakpoint of their own and the box
   * on screen is always the box the magnet reserves (56px on phones and
   * tablets, 62px on desktop).
   */
  readonly sizeVar = computed(() => `${this.positionService.size()}px`);
  readonly figureWidthVar = computed(
    () => `${this.positionService.figure().width}px`,
  );
  readonly figureHeightVar = computed(
    () => `${this.positionService.figure().height}px`,
  );

  /** The bubble grows with the figure, but only half as much. */
  readonly textScale = computed(
    () => 1 + (this.positionService.factor() - 1) / 2,
  );

  private readonly systemStill = signal(false);
  /** Asked for less motion, in the device or in «Mi perfil». */
  readonly still = computed(
    () => this.systemStill() || panelReading().reduced_motion,
  );

  /** Index of the visible frame in `frames()`; 0 is the resting pose. */
  readonly frame = signal(0);

  /**
   * Frame that was visible before the last change; kept opaque under the
   * incoming one for the length of the crossfade, then released.
   */
  readonly prevFrame = signal<number | null>(null);

  private readonly bubbleRef = viewChild<ElementRef<HTMLElement>>('bubble');
  private readonly linkRef = viewChild<ElementRef<HTMLElement>>('link');
  private readonly anchorRef = viewChild<ElementRef<HTMLElement>>('anchor');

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

  // ── What Vex is doing ───────────────────────────────────────────────────

  /** Outcome or work going on, in words; `null` when Vex is just around. */
  readonly status = computed(() => {
    const mood = this.activity.mood();
    const lead = this.activity.lead();
    if (!mood || !lead || this.vexOpen()) return null;
    const { working, ready, needs, failed } = this.activity.tally();
    let detail: string | null = null;
    if (working + ready + needs + failed > 1) {
      detail = [
        needs && `${needs} te ${needs === 1 ? 'espera' : 'esperan'}`,
        failed && `${failed} sin terminar`,
        ready && `${ready} ${ready === 1 ? 'lista' : 'listas'}`,
        working && `${working} en curso`,
      ]
        .filter(Boolean)
        .join(' · ');
    } else if (mood === 'working' && lead.progress) {
      detail = `Paso ${lead.progress.step} de ${lead.progress.total}`;
    } else if (mood === 'needs') {
      detail =
        lead.needs === 'answer'
          ? 'Tengo una pregunta'
          : 'Hay un cambio por aprobar';
    }
    return {
      title: VEX_FAB_MOOD_TITLES[mood],
      detail,
      // A new step does not bring back a closed bubble; a new outcome does.
      key: [lead.stream_id, mood, working, ready, needs, failed].join(':'),
    };
  });

  private readonly closedStatus = signal<string | null>(null);

  /** The bubble, unless it was closed; its voice controls are always at hand. */
  readonly shownStatus = computed(() => {
    const status = this.status();
    if (!status) return null;
    return status.key !== this.closedStatus() ||
      this.voice.speaking() ||
      this.voice.blocked()
      ? status
      : null;
  });

  readonly linkLabel = computed(() => {
    const title = this.status()?.title;
    return title ? `Abrir Vex: ${title}` : 'Abrir Vex';
  });

  // ── Dragging (same machine and rules as the old Vexi dock) ──────────────

  /** What the pointer on the button is doing right now. */
  readonly gesture = signal<VexFabGesture>('idle');

  /** True while the button glides back to its side after a drag. */
  readonly settling = signal(false);

  /** True while the landing shake plays. */
  readonly wobbling = signal(false);

  private readonly position = this.positionService.position;

  readonly transform = computed(() => {
    const { x, y } = this.position();
    return `translate3d(${x}px, ${y}px, 0)`;
  });

  /**
   * Side the bubble opens to, frozen while a drag lasts (Vexi's
   * `anchorFrozen`). Both predicates below derive from `position()`, which is
   * rewritten on every pointermove; frozen, the bubble side flips once when
   * the glide lands instead of each time the button crosses the middle.
   */
  private readonly anchorFrozen = signal<{
    left: boolean;
    top: boolean;
  } | null>(null);

  /**
   * The button sits on the left half of the viewport, so the bubble opens
   * rightward instead of off-screen.
   */
  readonly anchoredLeft = computed(() => {
    const frozen = this.anchorFrozen();
    if (frozen) return frozen.left;
    if (!this.isBrowser) return false;
    return (
      this.position().x + this.positionService.size() / 2 <
      window.innerWidth / 2
    );
  });

  /** Vertical counterpart: on the upper half the bubble grows downward. */
  readonly anchoredTop = computed(() => {
    const frozen = this.anchorFrozen();
    if (frozen) return frozen.top;
    if (!this.isBrowser) return false;
    return (
      this.position().y + this.positionService.size() / 2 <
      window.innerHeight / 2
    );
  });

  private origin = { x: 0, y: 0 };
  private grabOffset = { x: 0, y: 0 };
  private activePointerId: number | null = null;
  /** Kind of the last pointer pressed on the button (`contextmenu` policy). */
  private lastPointerType: string | null = null;
  /**
   * Set when a press caught the button mid-glide: the glide was cut where the
   * button was painted, so whatever the press turns out to be (a tap, a
   * cancel) has to finish the trip to the side. A drag settles on its own.
   */
  private resumeSettle = false;
  /**
   * Set when a drag ends on the button: the click the browser fires right
   * after that pointerup must not open Vex. Cleared by that click, by the next
   * pointerdown or by a key press, so it can never eat a later real tap.
   */
  private suppressClick = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private settleShakeTimer: ReturnType<typeof setTimeout> | null = null;
  private wobbleTimer: ReturnType<typeof setTimeout> | null = null;
  private wobbleFrame: number | null = null;

  private cycleTimer: ReturnType<typeof setTimeout> | null = null;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private bubbleTimer: ReturnType<typeof setTimeout> | null = null;
  private prevFrameTimer: ReturnType<typeof setTimeout> | null = null;
  /** Epoch ms when the armed bubble auto-close fires. */
  private bubbleDueAt = 0;
  /** Auto-close time left while it is paused by hover or focus. */
  private bubbleRemaining = 0;
  private bubbleHovered = false;
  private bubbleFocused = false;
  /** Epoch ms when the armed cycle fires. */
  private cycleDueAt = 0;
  /** Wait left before the next cycle; kept while the tab is hidden. */
  private cycleRemaining = 0;
  private lastGreetingIndex = -1;
  private playing = false;

  private moodTimer: ReturnType<typeof setTimeout> | null = null;
  /** Mood being drawn and the beat it goes by. */
  private scene: { mood: VexMood; beat: number } | null = null;
  /** Drawing the mood asked for; shown as soon as it is downloaded. */
  private wanted: number | null = null;
  private readonly loaded = new Set<number>();

  constructor() {
    if (!this.isBrowser) return;

    const onVisibilityChange = (): void => this.handleVisibilityChange();
    this.document.addEventListener('visibilitychange', onVisibilityChange);

    // Capture phase on the host: runs before the link's own RouterLink click
    // handler, so stopping it here keeps a drag from navigating.
    const host = this.hostRef.nativeElement;
    const onClickCapture = (event: MouseEvent): void =>
      this.swallowClickAfterDrag(event);
    host.addEventListener('click', onClickCapture, true);

    // Position depends on the window size, so it is resolved once rendered in
    // a browser (same as the Vexi dock).
    afterNextRender(() => this.positionService.restore());

    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const onMotionChange = (): void => this.systemStill.set(motion.matches);
    if (motion) {
      onMotionChange();
      motion.addEventListener?.('change', onMotionChange);
    }

    // Vex speaks only while its figure is on screen.
    effect((onCleanup) => {
      if (this.vexOpen()) return;
      const release = untracked(() => this.voice.attach());
      // Leaving for the POS is not opening Vex: what it was saying waits.
      onCleanup(() => release(untracked(() => this.vexOpen())));
    });

    // Opening Vex stops any cycle and the wait; closing it starts a fresh
    // random wait. The first run (Vex closed) arms the first greeting. Work
    // going on or an outcome waiting takes the place of the greetings.
    effect(() => {
      const open = this.vexOpen();
      const mood = this.activity.mood();
      const still = this.still();
      untracked(() => {
        this.stopScene();
        if (open) {
          // A hidden, inert button cannot receive the pointerup: never leave
          // a gesture hanging that would block the next drag.
          this.abortGesture();
          this.stopPlayback();
          this.clearCycleTimer();
        } else if (mood) {
          this.stopGreeting();
          this.clearCycleTimer();
          this.moodSeen.set(true);
          this.scene = { mood, beat: 0 };
          this.playScene(still);
        } else {
          this.stopPlayback();
          this.armCycle(nextVexFabCycleDelay());
        }
      });
    });

    this.destroyRef.onDestroy(() => {
      this.document.removeEventListener(
        'visibilitychange',
        onVisibilityChange,
      );
      host.removeEventListener('click', onClickCapture, true);
      motion?.removeEventListener?.('change', onMotionChange);
      this.stopScene();
      this.clearCycleTimer();
      this.clearPlaybackTimers();
      this.clearPrevFrameTimer();
      this.clearSettleTimers();
      this.clearWobble();
    });
  }

  // ── Gesture machine ─────────────────────────────────────────────────────
  //
  // The old Vexi dock's machine, minus its long-press voice mode. Tap and drag
  // begin with the same pointerdown and are told apart by 8px of travel: below
  // it the press is a tap and the link's own click opens Vex; past it the
  // button follows the pointer and the click that follows is swallowed.

  onPointerDown(event: PointerEvent): void {
    this.suppressClick = false;
    this.lastPointerType = event.pointerType;
    if (!this.isBrowser || this.gesture() !== 'idle') return;
    // Only the main mouse button drags. The right one opens the browser's
    // menu for the link (open in a new tab) and the middle one keeps the
    // browser's own middle-click.
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    this.activePointerId = event.pointerId;
    this.origin = { x: event.clientX, y: event.clientY };

    // Mid-glide `position()` is already the glide's destination: grabbed
    // against it, the button would jump from where it is painted to the side
    // plus the pointer's travel. Caught where it is seen instead.
    if (this.settling()) this.interruptSettle();

    const { x, y } = this.position();
    this.grabOffset = { x: event.clientX - x, y: event.clientY - y };

    // Keeps pointermove/up flowing to the button even when the pointer leaves
    // its box mid-drag. A pointer the browser no longer tracks throws; the
    // drag still works while the pointer stays over the button.
    try {
      (event.currentTarget as Element | null)?.setPointerCapture?.(
        event.pointerId,
      );
    } catch {
      // No active pointer with that id: nothing to capture.
    }

    this.gesture.set('pending');
  }

  onPointerMove(event: PointerEvent): void {
    if (event.pointerId !== this.activePointerId) return;

    const gesture = this.gesture();
    if (gesture === 'idle') return;

    if (gesture === 'pending') {
      const dx = event.clientX - this.origin.x;
      const dy = event.clientY - this.origin.y;
      if (Math.hypot(dx, dy) <= VEX_FAB_DRAG_THRESHOLD_PX) return;
      this.beginDrag();
    }

    this.positionService.moveTo(
      event.clientX - this.grabOffset.x,
      event.clientY - this.grabOffset.y,
    );
  }

  onPointerUp(event: PointerEvent): void {
    if (event.pointerId !== this.activePointerId) return;

    const gesture = this.gesture();
    this.activePointerId = null;

    // `pending` is a tap: the link's click opens Vex (the same path as Enter
    // and as middle/ctrl-click to a new tab). A tap that caught the glide only
    // finishes the trip to the side.
    if (gesture === 'drag') {
      this.suppressClick = true;
      this.settleToEdge();
    } else if (this.resumeSettle) {
      this.settleToEdge();
    }

    if (gesture !== 'idle') this.gesture.set('idle');
  }

  /**
   * The OS took the pointer away (call, notification, gesture navigation).
   * An abort, never a tap: an interrupted drag still lands on its side.
   */
  onPointerCancel(event: PointerEvent): void {
    if (event.pointerId !== this.activePointerId) return;
    this.abortGesture();
  }

  /** A key on the button is never the tail of a drag. */
  onLinkKeydown(): void {
    this.suppressClick = false;
  }

  /**
   * A long press with a finger or a pen would open the system callout in the
   * middle of a drag, so it is cancelled for them. With the mouse (and from
   * the keyboard) the browser's menu stays: it offers to open Vex in a new
   * tab.
   */
  onContextMenu(event: Event): void {
    if (this.lastPointerType === 'touch' || this.lastPointerType === 'pen') {
      event.preventDefault();
    }
  }

  onViewportChange(): void {
    this.positionService.reclamp();
  }

  /**
   * Enters `drag`. Whatever greeting is running gives way to it (the Vexi
   * dock hid its bubble as soon as it was dragged), an unfinished glide stops
   * so it cannot trail the finger, and the bubble side is frozen.
   */
  private beginDrag(): void {
    this.clearSettleTimers();
    this.settling.set(false);
    this.anchorFrozen.set(null);
    this.freezeAnchor();
    this.gesture.set('drag');
    if (this.playing) this.dismissGreeting();
  }

  /**
   * Ends whatever gesture is open without it counting as a tap. Also bound to
   * `lostpointercapture`, which follows every pointerup/cancel: idle by then,
   * so it does nothing; it only acts when the capture was lost while the
   * gesture was still open and its up/cancel will never reach the button.
   */
  abortGesture(): void {
    const gesture = this.gesture();
    this.activePointerId = null;
    if (gesture === 'drag' || this.resumeSettle) this.settleToEdge();
    if (gesture !== 'idle') this.gesture.set('idle');
  }

  /**
   * Stops the glide where the button is painted right now. The glide is a CSS
   * transition, so that point only exists in the computed transform. The
   * bubble side frozen by the previous drag is released too (the glide never
   * crosses the middle, so the painted point is already on its final half); a
   * drag freezes it again and a tap re-lands with its own release.
   */
  private interruptSettle(): void {
    const painted = this.paintedPosition();
    this.clearSettleTimers();
    this.settling.set(false);
    this.anchorFrozen.set(null);
    if (painted) this.positionService.moveTo(painted.x, painted.y);
    this.resumeSettle = true;
  }

  /** Top-left corner as painted (mid-transition included), if readable. */
  private paintedPosition(): VexFabPosition | null {
    const anchor = this.anchorRef()?.nativeElement;
    if (!anchor) return null;
    const transform = getComputedStyle(anchor).transform;
    if (!transform || transform === 'none') return null;
    try {
      const matrix = new DOMMatrixReadOnly(transform);
      if (!Number.isFinite(matrix.m41) || !Number.isFinite(matrix.m42)) {
        return null;
      }
      return { x: matrix.m41, y: matrix.m42 };
    } catch {
      return null;
    }
  }

  /** Fixes the bubble side for the rest of the gesture. */
  private freezeAnchor(): void {
    if (!this.isBrowser) return;
    this.anchorFrozen.set({
      left: this.anchoredLeft(),
      top: this.anchoredTop(),
    });
  }

  /**
   * Snaps to the nearest side as a glide, then shakes on landing. Two timers:
   * the shake starts before the glide ends, which a single timer cannot place.
   */
  private settleToEdge(): void {
    this.resumeSettle = false;
    this.positionService.snapToEdge();

    if (!this.isBrowser) return;
    this.clearSettleTimers();
    this.settling.set(true);

    this.settleShakeTimer = setTimeout(() => {
      this.settleShakeTimer = null;
      this.wobble();
    }, VEX_FAB_SETTLE_MS - VEX_FAB_WOBBLE_LEAD_MS);

    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.settling.set(false);
      // Released on landing, not on pointerup: the bubble side changes once,
      // hidden by the arrival.
      this.anchorFrozen.set(null);
    }, VEX_FAB_SETTLE_MS);
  }

  /**
   * Plays the landing shake once. The class comes off and back on in the next
   * frame because CSS will not restart an animation that is already applied.
   */
  private wobble(): void {
    if (!this.isBrowser) return;
    this.clearWobble();

    this.wobbleFrame = requestAnimationFrame(() => {
      this.wobbleFrame = null;
      this.wobbling.set(true);
      this.wobbleTimer = setTimeout(() => {
        this.wobbleTimer = null;
        this.wobbling.set(false);
      }, VEX_FAB_WOBBLE_MS);
    });
  }

  /** The click that ends a drag lands on the link: it must not open Vex. */
  private swallowClickAfterDrag(event: MouseEvent): void {
    if (!this.suppressClick) return;
    const link = this.linkRef()?.nativeElement;
    if (
      !link ||
      !(event.target instanceof Node) ||
      !link.contains(event.target)
    ) {
      return;
    }
    this.suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  /** Moving (dragged or still gliding to its side): no greeting may start. */
  private isMoving(): boolean {
    return this.gesture() === 'drag' || this.settling();
  }

  /**
   * Close button and Escape: dismisses the bubble and goes back to frame 1.
   * Keyboard focus inside the bubble moves back to the button.
   */
  closeBubble(): void {
    this.dismissGreeting();
  }

  /** The auto-close waits while the pointer is over the bubble. */
  onBubbleHover(over: boolean): void {
    this.bubbleHovered = over;
    this.syncBubbleTimer();
  }

  /** The auto-close waits while keyboard focus is inside the bubble. */
  onBubbleFocusIn(): void {
    this.bubbleFocused = true;
    this.syncBubbleTimer();
  }

  onBubbleFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (next && this.bubbleRef()?.nativeElement.contains(next)) return;
    this.bubbleFocused = false;
    this.syncBubbleTimer();
  }

  /** Tapping the bubble opens Vex, same destination as the button. */
  openVexFromBubble(): void {
    this.endCycle();
    this.openVex();
  }

  openVex(): void {
    void this.router.navigateByUrl(this.vexRoute());
  }

  /** Closes the bubble (and quiets Vex); the figure keeps telling. */
  closeStatus(): void {
    const bubble = this.bubbleRef()?.nativeElement;
    const hadFocus = !!bubble && bubble.contains(this.document.activeElement);
    this.closedStatus.set(this.status()?.key ?? null);
    if (this.voice.speaking() || this.voice.blocked()) this.voice.mute();
    if (hadFocus) this.linkRef()?.nativeElement.focus();
  }

  // ── Mood ────────────────────────────────────────────────────────────────

  /** Draws the current beat and arms the next one, if the scene moves on. */
  private playScene(still = this.still()): void {
    if (!this.scene) return;
    const { intro, loop, still: fixed } = VEX_FAB_SCENES[this.scene.mood];
    if (still) {
      this.want(fixed);
      return;
    }
    const { beat } = this.scene;
    const drawing =
      beat < intro.length
        ? intro[beat]
        : loop[(beat - intro.length) % loop.length];
    this.want(drawing);
    const rests = loop.length === 1 && beat >= intro.length;
    if (rests || this.document.hidden) return;
    this.moodTimer = setTimeout(() => {
      this.moodTimer = null;
      if (!this.scene) return;
      this.scene.beat++;
      this.playScene();
    }, vexFabMoodFrameMs(drawing));
  }

  /** Never a blank Vex: a drawing still on its way waits for its download. */
  private want(index: number): void {
    this.wanted = index;
    if (this.loaded.has(index)) this.showFrame(index);
  }

  onFrameLoad(index: number): void {
    this.loaded.add(index);
    if (this.wanted === index) this.showFrame(index);
  }

  private stopScene(): void {
    this.clearMoodTimer();
    this.scene = null;
    this.wanted = null;
  }

  private clearMoodTimer(): void {
    if (this.moodTimer === null) return;
    clearTimeout(this.moodTimer);
    this.moodTimer = null;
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
    if (this.scene) {
      this.clearMoodTimer();
      if (!this.document.hidden) this.playScene();
      return;
    }
    if (this.document.hidden) {
      if (this.cycleTimer !== null) {
        this.cycleRemaining = Math.max(0, this.cycleDueAt - Date.now());
        this.clearCycleTimer();
      }
      // Nobody can see a greeting in a hidden tab: drop it and wait again.
      if (this.playing) this.dismissGreeting();
      return;
    }

    if (this.cycleTimer === null && !this.playing && !this.vexOpen()) {
      this.armCycle(this.cycleRemaining);
    }
  }

  // ── Cycle ───────────────────────────────────────────────────────────────

  private startCycle(): void {
    if (this.vexOpen() || this.scene) return;
    // A hidden tab cannot see the greeting and a button on the move must not
    // wave: wait a fresh while instead.
    if (this.document.hidden || this.isMoving()) {
      this.armCycle(nextVexFabCycleDelay());
      return;
    }
    this.playing = true;
    if (this.still()) {
      this.showGreeting();
      return;
    }
    this.showFrame(0);
    this.advanceFrame();
  }

  private advanceFrame(): void {
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      const next = this.frame() + 1;
      this.showFrame(next);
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
    this.bubbleHovered = false;
    this.bubbleFocused = false;
    this.startBubbleTimer(VEX_FAB_BUBBLE_MS);
  }

  private startBubbleTimer(delay: number): void {
    this.clearBubbleTimer();
    this.bubbleDueAt = Date.now() + delay;
    this.bubbleTimer = setTimeout(() => {
      this.bubbleTimer = null;
      this.dismissGreeting();
    }, delay);
  }

  /** Pauses the auto-close while hovered or focused; resumes what was left. */
  private syncBubbleTimer(): void {
    if (this.greetingIndex() === null) return;
    if (this.bubbleHovered || this.bubbleFocused) {
      if (this.bubbleTimer === null) return;
      this.bubbleRemaining = Math.max(0, this.bubbleDueAt - Date.now());
      this.clearBubbleTimer();
    } else if (this.bubbleTimer === null) {
      this.startBubbleTimer(this.bubbleRemaining);
    }
  }

  /** Ends the cycle; focus that was inside the bubble returns to the button. */
  private dismissGreeting(): void {
    const bubble = this.bubbleRef()?.nativeElement;
    const hadFocus =
      !!bubble && bubble.contains(this.document.activeElement);
    this.endCycle();
    if (hadFocus) this.linkRef()?.nativeElement.focus();
  }

  /** Crossfades to `index`, keeping the outgoing frame opaque underneath. */
  private showFrame(index: number): void {
    const current = this.frame();
    if (index === current) return;
    this.clearPrevFrameTimer();
    this.frame.set(index);
    if (this.still()) {
      this.prevFrame.set(null);
      return;
    }
    this.prevFrame.set(current);
    this.prevFrameTimer = setTimeout(() => {
      this.prevFrameTimer = null;
      this.prevFrame.set(null);
    }, this.crossfadeMs());
  }

  /** Back to frame 1 (crossfaded), no bubble, next cycle armed. */
  private endCycle(): void {
    this.stopPlayback();
    if (!this.vexOpen() && !this.scene) this.armCycle(nextVexFabCycleDelay());
  }

  /** Back to frame 1 with no bubble; does not schedule anything. */
  private stopPlayback(): void {
    this.stopGreeting();
    this.showFrame(0);
  }

  private stopGreeting(): void {
    this.clearPlaybackTimers();
    this.greetingIndex.set(null);
    this.bubbleHovered = false;
    this.bubbleFocused = false;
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
    this.clearBubbleTimer();
  }

  private clearBubbleTimer(): void {
    if (this.bubbleTimer === null) return;
    clearTimeout(this.bubbleTimer);
    this.bubbleTimer = null;
  }

  private clearPrevFrameTimer(): void {
    if (this.prevFrameTimer === null) return;
    clearTimeout(this.prevFrameTimer);
    this.prevFrameTimer = null;
  }

  private clearSettleTimers(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.settleShakeTimer !== null) {
      clearTimeout(this.settleShakeTimer);
      this.settleShakeTimer = null;
    }
  }

  private clearWobble(): void {
    if (this.wobbleFrame !== null) {
      cancelAnimationFrame(this.wobbleFrame);
      this.wobbleFrame = null;
    }
    if (this.wobbleTimer !== null) {
      clearTimeout(this.wobbleTimer);
      this.wobbleTimer = null;
    }
    this.wobbling.set(false);
  }
}
