import { Component, ElementRef, computed, inject, input, output, signal } from '@angular/core';
import { DOCUMENT } from '@angular/common';

import { IconComponent } from '../icon/icon.component';
import {
  BannerDismissService,
  BannerDismissType,
  BannerSnooze,
  DAY_MS,
  DEFAULT_BANNER_SNOOZE_MS,
} from './banner-dismiss.service';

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
 * - Expanded state (only on user request): full detail, projected actions
 *   and the "No volver a mostrar" option when `allowForever` is true.
 * - X snoozes the banner (7 days by default; critical notices pass a shorter
 *   `snooze` and `allowForever=false`). Persistence lives in
 *   `BannerDismissService`, per user and per store/organization.
 *
 * Callers keep their own visibility rules and wrap this component in an
 * `@if`; this component only owns layout and the dismissal state.
 */
@Component({
  selector: 'app-dismissible-banner',
  standalone: true,
  imports: [IconComponent],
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
          [attr.aria-label]="closeLabel()"
          [attr.title]="closeHint()"
          (click)="close()"
        >
          <app-icon name="close" [size]="16" />
        </button>

        @if (expanded()) {
          <div class="dismissible-banner__more" [id]="panelId">
            @if (detail()) {
              <p class="dismissible-banner__detail">{{ detail() }}</p>
            }
            <div class="dismissible-banner__options">
              @if (allowForever()) {
                <button
                  type="button"
                  class="dismissible-banner__forever"
                  (click)="dismissForever()"
                >
                  No volver a mostrar
                </button>
              } @else {
                <span class="dismissible-banner__note">
                  Aviso importante: con la X lo ocultas {{ snoozeText() }}; volverá a aparecer.
                </span>
              }
            </div>
          </div>
        }
      </section>
    }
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
  /** False for critical notices: only snooze, never "don't show again". */
  readonly allowForever = input<boolean>(true);
  /** What the X does: `'session'` or a duration in ms (7 days by default). */
  readonly snooze = input<BannerSnooze>(DEFAULT_BANNER_SNOOZE_MS);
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
  readonly panelId = `dismissible-banner-panel-${++nextPanelId}`;

  readonly dismissed = computed(() =>
    this.dismissals.isDismissed(this.bannerId(), this.version()),
  );

  /** Critical tones may surface a short CTA at rest on phones. */
  readonly critical = computed(
    () => this.tone() === 'warning' || this.tone() === 'danger',
  );

  readonly toneClass = computed(
    () => `dismissible-banner dismissible-banner--${this.tone()}`,
  );

  readonly snoozeText = computed(() => {
    const snooze = this.snooze();
    if (snooze === 'session') return 'hasta que cierres esta sesión del navegador';
    const hours = Math.round(snooze / (60 * 60 * 1000));
    if (snooze % DAY_MS === 0) {
      const days = snooze / DAY_MS;
      return days === 1 ? 'por 24 horas' : `por ${days} días`;
    }
    return `por ${hours} horas`;
  });

  readonly closeHint = computed(() => `Ocultar ${this.snoozeText()}`);

  toggle(): void {
    this.expanded.update((open) => !open);
  }

  close(): void {
    this.moveFocusOut();
    this.dismissals.snooze(this.bannerId(), this.version(), this.snooze());
    this.expanded.set(false);
    this.dismissedBy.emit('snoozed');
  }

  dismissForever(): void {
    if (!this.allowForever()) return;
    this.moveFocusOut();
    this.dismissals.dismissForever(this.bannerId(), this.version());
    this.expanded.set(false);
    this.dismissedBy.emit('forever');
  }

  /**
   * The focused button is about to disappear: hand focus to the page's
   * `<main>` so keyboard and screen-reader users do not land on `<body>`.
   */
  private moveFocusOut(): void {
    const active = this.document.activeElement;
    if (!active || !this.host.nativeElement.contains(active)) return;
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
