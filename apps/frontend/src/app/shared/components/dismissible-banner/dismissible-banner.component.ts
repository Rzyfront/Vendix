import { Component, ElementRef, computed, inject, input, output, signal } from '@angular/core';
import { DOCUMENT } from '@angular/common';

import { IconComponent } from '../icon/icon.component';
import { BannerDismissService, BannerDismissType } from './banner-dismiss.service';
import {
  BannerDismissChoice,
  BannerDismissModalComponent,
} from './banner-dismiss-modal.component';

export type DismissibleBannerTone = 'primary' | 'info' | 'warning' | 'danger';

/** Hard cap for the resting banner on phones (padding, border and X included). */
export const DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX = 60;

let nextPanelId = 0;

/**
 * Compact, dismissible dashboard banner shared by the admin layouts.
 *
 * - Resting state: one row with icon, truncated title + one-line summary,
 *   "Ver más" toggle and close (X). On phones it is capped at
 *   `DISMISSIBLE_BANNER_REST_MAX_HEIGHT_PX` via the `dismissible-banner--rest`
 *   class (explicit `max-height`, not content driven) and the projected
 *   actions stay hidden until the user expands it.
 * - Critical tones (`warning`/`danger`) may project a short CTA with the
 *   `bannerPrimary` attribute (icon + one word, >=40px touch area). It stays
 *   visible at rest on phones so the main action (e.g. "Pagar") is one tap
 *   away; it is hidden on desktop and when expanded, where the full actions
 *   show instead.
 * - Dismissing moves focus to the page `<main>` (made focusable with a
 *   temporary `tabindex="-1"`, removed on blur) instead of `<body>`.
 * - Optional `actionLabel`: the title area becomes a button that emits
 *   `activate` (the weekly report opens its summary this way).
 * - Phone sizes that make up the 60px row (padding, 40px controls, line
 *   heights) are in px so a larger root font cannot clip the X.
 * - Expanded state (only on user request): full detail and projected actions.
 * - QUI-1286: the X opens `app-banner-dismiss-modal` ("¿Cuándo quieres que te
 *   lo recordemos?": mañana / en una semana / en un mes + "No volver a
 *   mostrar" when `allowForever`). Legal-obligation notices pass
 *   `allowForever=false` and a `maxSnoozeMs` cap. Escape or a tap outside
 *   closes the modal and keeps the banner. Persistence lives in
 *   `BannerDismissService`: in the user's account, per store/organization.
 *
 * Callers keep their own visibility rules and wrap this component in an
 * `@if`; this component only owns layout and the dismissal state.
 */
@Component({
  selector: 'app-dismissible-banner',
  standalone: true,
  imports: [IconComponent, BannerDismissModalComponent],
  template: `
    @if (!dismissed()) {
      <section
        class="dismissible-banner"
        [class]="toneClass()"
        [class.dismissible-banner--rest]="!expanded()"
        [class.dismissible-banner--expanded]="expanded()"
        [class.dismissible-banner--critical]="critical()"
        [attr.role]="role()"
        [attr.aria-label]="title()"
      >
        <span class="dismissible-banner__icon" aria-hidden="true">
          <app-icon [name]="icon()" [size]="16" />
        </span>

        @if (actionLabel()) {
          <button
            type="button"
            class="dismissible-banner__text dismissible-banner__text--action"
            [attr.aria-label]="actionLabel()"
            (click)="activate.emit()"
          >
            <strong class="dismissible-banner__title">{{ title() }}</strong>
            @if (detail() && !expanded()) {
              <span class="dismissible-banner__summary">{{ detail() }}</span>
            }
          </button>
        } @else {
          <div class="dismissible-banner__text">
            <strong class="dismissible-banner__title">{{ title() }}</strong>
            @if (detail() && !expanded()) {
              <span class="dismissible-banner__summary">{{ detail() }}</span>
            }
          </div>
        }

        <div class="dismissible-banner__actions">
          <ng-content />
        </div>

        @if (critical()) {
          <div class="dismissible-banner__primary">
            <ng-content select="[bannerPrimary]" />
          </div>
        }

        <button
          type="button"
          class="dismissible-banner__toggle"
          [attr.aria-expanded]="expanded()"
          [attr.aria-controls]="expanded() ? panelId : null"
          [attr.aria-label]="expanded() ? 'Ver menos' : 'Ver más'"
          (click)="toggle()"
        >
          <span class="dismissible-banner__toggle-label sr-only">
            {{ expanded() ? 'Ver menos' : 'Ver más' }}
          </span>
          <app-icon [name]="expanded() ? 'chevron-up' : 'chevron-down'" [size]="16" />
        </button>

        <button
          type="button"
          class="dismissible-banner__close"
          aria-haspopup="dialog"
          [attr.aria-label]="closeLabel()"
          [attr.title]="closeHint"
          (click)="close()"
        >
          <app-icon name="close" [size]="16" />
        </button>

        @if (expanded()) {
          <div class="dismissible-banner__more" [id]="panelId">
            @if (detail()) {
              <p class="dismissible-banner__detail">{{ detail() }}</p>
            }
          </div>
        }
      </section>
    }
    <app-banner-dismiss-modal
      [isOpen]="modalOpen()"
      (isOpenChange)="modalOpen.set($event)"
      [bannerTitle]="title()"
      [allowForever]="allowForever()"
      [maxSnoozeMs]="maxSnoozeMs()"
      (choose)="apply($event)"
    />
  `,
  styleUrl: './dismissible-banner.component.css',
})
export class DismissibleBannerComponent {
  private readonly dismissals = inject(BannerDismissService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly document = inject(DOCUMENT);

  /** Stable id used in the storage key (e.g. `fiscal-obligation`). */
  readonly bannerId = input.required<string>();
  /** Content version; a new version re-shows a dismissed banner. */
  readonly version = input<string>('');
  readonly title = input.required<string>();
  readonly detail = input<string>('');
  readonly icon = input<string>('info');
  readonly tone = input<DismissibleBannerTone>('primary');
  readonly role = input<'status' | 'alert'>('status');
  /** False for legal obligations: only snooze, never "don't show again". */
  readonly allowForever = input<boolean>(true);
  /** Longest "remind me later" offered (ms); null = the standard options. */
  readonly maxSnoozeMs = input<number | null>(null);
  /**
   * Version a "don't show again" applies to (defaults to `version`). Banners
   * whose text changes often pass a stable value so it stays definitive.
   */
  readonly foreverVersion = input<string | null>(null);
  readonly closeLabel = input<string>('Cerrar aviso');
  /**
   * When set, the title/summary area becomes a button with this aria-label
   * that emits `activate` (e.g. "open the weekly report").
   */
  readonly actionLabel = input<string>('');

  /** Emits when the user activates the title area (needs `actionLabel`). */
  readonly activate = output<void>();

  /** Emits after the user snoozes or permanently dismisses the banner. */
  readonly dismissedBy = output<BannerDismissType>();

  readonly expanded = signal(false);
  /** The "¿Cuándo quieres que te lo recordemos?" modal. */
  readonly modalOpen = signal(false);
  readonly panelId = `dismissible-banner-panel-${++nextPanelId}`;

  private readonly effectiveForeverVersion = computed(
    () => this.foreverVersion() ?? this.version(),
  );

  readonly dismissed = computed(() =>
    this.dismissals.isDismissed(
      this.bannerId(),
      this.version(),
      undefined,
      this.effectiveForeverVersion(),
      { allowForever: this.allowForever(), maxSnoozeMs: this.maxSnoozeMs() },
    ),
  );

  /** Critical tones may surface a short CTA at rest on phones. */
  readonly critical = computed(
    () => this.tone() === 'warning' || this.tone() === 'danger',
  );

  readonly toneClass = computed(
    () => `dismissible-banner dismissible-banner--${this.tone()}`,
  );

  readonly closeHint = 'Ocultar: elige cuándo recordártelo';

  toggle(): void {
    this.expanded.update((open) => !open);
  }

  /** X: asks when to remind (the banner stays until the user chooses). */
  close(): void {
    this.modalOpen.set(true);
  }

  /** Applies the modal choice: snooze N ms, or don't show again. */
  apply(choice: BannerDismissChoice): void {
    if (choice.kind === 'forever') {
      if (!this.allowForever()) return;
      this.hide(() =>
        this.dismissals.dismissForever(this.bannerId(), this.effectiveForeverVersion()),
      );
      this.dismissedBy.emit('forever');
      return;
    }
    const max = this.maxSnoozeMs();
    const ms = max === null ? choice.ms : Math.min(choice.ms, max);
    this.hide(() => this.dismissals.snooze(this.bannerId(), this.version(), ms));
    this.dismissedBy.emit('snoozed');
  }

  private hide(write: () => void): void {
    this.modalOpen.set(false);
    this.moveFocusOut();
    write();
    this.expanded.set(false);
    // The modal restores focus to the X while the banner is being removed:
    // once rendering settles, make sure focus did not fall to <body>.
    setTimeout(() => this.moveFocusOut(), 0);
  }

  /**
   * The focused control is about to disappear: hand focus to the page's
   * `<main>` so keyboard and screen-reader users do not land on `<body>`.
   */
  private moveFocusOut(): void {
    const active = this.document.activeElement;
    const lost = !active || active === this.document.body;
    if (!lost && !this.host.nativeElement.contains(active)) return;
    const main = this.document.querySelector<HTMLElement>('main');
    if (!main) return;
    if (!main.hasAttribute('tabindex')) {
      // Temporary: once focus leaves <main>, it stops being focusable again.
      main.setAttribute('tabindex', '-1');
      main.addEventListener('blur', () => main.removeAttribute('tabindex'), {
        once: true,
      });
    }
    main.focus({ preventScroll: true });
  }
}
