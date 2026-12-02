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
  styles: [
    `
      :host {
        display: block;
      }

      /* Mobile-first: the base styles ARE the compact phone layout. */
      .dismissible-banner {
        --db-tone: var(--color-primary);
        box-sizing: border-box;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        column-gap: 8px;
        row-gap: 4px;
        /* px, not rem: a larger root font must not grow the 60px resting row. */
        padding: 8px 4px 8px 12px;
        border-bottom: 1px solid color-mix(in srgb, var(--db-tone) 25%, transparent);
        background: color-mix(in srgb, var(--db-tone) 7%, var(--color-surface));
        color: var(--color-text-primary);
      }

      /* Hard cap at rest: 60px including padding, border and the X. */
      .dismissible-banner--rest {
        max-height: 60px;
        overflow: hidden;
      }

      .dismissible-banner--info {
        --db-tone: var(--color-info);
      }
      .dismissible-banner--warning {
        --db-tone: var(--color-warning);
      }
      .dismissible-banner--danger {
        --db-tone: var(--color-error);
      }

      .dismissible-banner__icon {
        order: 1;
        display: grid;
        place-items: center;
        width: 28px;
        height: 28px;
        flex: 0 0 auto;
        border-radius: 8px;
        color: var(--db-tone);
        background: color-mix(in srgb, var(--db-tone) 12%, transparent);
      }

      .dismissible-banner__text {
        order: 2;
        flex: 1 1 0;
        min-width: 0;
        display: flex;
        flex-direction: column;
      }

      .dismissible-banner__title,
      .dismissible-banner__summary {
        display: block;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
      }

      .dismissible-banner__text--action {
        align-self: stretch;
        justify-content: center;
        padding: 0;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
      }

      .dismissible-banner__text--action:hover .dismissible-banner__title {
        text-decoration: underline;
      }

      .dismissible-banner__text--action:focus-visible {
        outline: 2px solid var(--db-tone);
        outline-offset: 2px;
      }

      .dismissible-banner__title {
        font-size: 0.8125rem;
        line-height: 18px;
        font-weight: 600;
      }

      .dismissible-banner__summary {
        font-size: 0.75rem;
        line-height: 16px;
        color: var(--color-text-secondary);
      }

      .dismissible-banner--expanded .dismissible-banner__title {
        white-space: normal;
      }

      .dismissible-banner__actions {
        order: 7;
        display: none;
        flex-wrap: wrap;
        align-items: center;
        gap: 0.5rem;
      }

      .dismissible-banner--expanded .dismissible-banner__actions {
        display: flex;
        flex-basis: 100%;
        padding-left: 2.25rem;
      }

      .dismissible-banner__actions:empty {
        display: none !important;
      }

      /*
       * Phone-only short CTA for critical notices, shown at rest between the
       * text and "Ver más". Same 40px row height, so the 60px cap holds.
       */
      .dismissible-banner__primary {
        order: 3;
        display: none;
        flex: 0 0 auto;
        align-items: center;
      }

      .dismissible-banner--critical.dismissible-banner--rest
        .dismissible-banner__primary {
        display: flex;
      }

      .dismissible-banner__primary:empty {
        display: none !important;
      }

      .dismissible-banner__primary ::ng-deep [bannerPrimary] {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.25rem;
        min-width: 40px;
        height: 40px;
        padding: 0 10px;
        border-radius: 10px;
        background: var(--db-tone);
        color: var(--color-text-on-primary, #fff);
        font-size: 0.8125rem;
        font-weight: 600;
        line-height: 1;
        white-space: nowrap;
        text-decoration: none;
      }

      .dismissible-banner__primary ::ng-deep [bannerPrimary]:focus-visible {
        outline: 2px solid var(--db-tone);
        outline-offset: 2px;
      }

      .dismissible-banner__toggle,
      .dismissible-banner__close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        min-width: 40px;
        height: 40px;
        flex: 0 0 auto;
        border: 0;
        border-radius: 10px;
        background: transparent;
        color: var(--color-text-secondary);
        font-size: 0.8125rem;
        font-weight: 600;
        cursor: pointer;
      }

      .dismissible-banner__toggle {
        order: 4;
      }
      .dismissible-banner__close {
        order: 5;
      }

      .dismissible-banner__toggle:hover,
      .dismissible-banner__close:hover {
        background: color-mix(in srgb, var(--db-tone) 10%, transparent);
        color: var(--color-text-primary);
      }

      .dismissible-banner__toggle:focus-visible,
      .dismissible-banner__close:focus-visible,
      .dismissible-banner__forever:focus-visible {
        outline: 2px solid var(--db-tone);
        outline-offset: 2px;
      }

      .dismissible-banner__more {
        order: 6;
        flex-basis: 100%;
        padding: 0 0.5rem 0.25rem 2.25rem;
        font-size: 0.8125rem;
        line-height: 1.25rem;
      }

      .dismissible-banner__detail {
        margin: 0 0 0.375rem;
        color: var(--color-text-secondary);
      }

      .dismissible-banner__options {
        display: flex;
        align-items: center;
        min-height: 2.5rem;
      }

      .dismissible-banner__forever {
        min-height: 2.5rem;
        padding: 0 0.25rem;
        border: 0;
        background: transparent;
        color: var(--db-tone);
        font-size: 0.8125rem;
        font-weight: 600;
        text-decoration: underline;
        cursor: pointer;
      }

      .dismissible-banner__note {
        font-size: 0.75rem;
        color: var(--color-text-secondary);
      }

      /* Desktop: same banner, lighter; actions inline and labelled toggle. */
      @media (min-width: 641px) {
        /* The 60px cap is a phone requirement; desktop never clips CTAs. */
        .dismissible-banner--rest {
          max-height: none;
        }

        .dismissible-banner {
          padding: 0.375rem 0.5rem 0.375rem 1rem;
          column-gap: 0.75rem;
        }

        .dismissible-banner__summary {
          font-size: 0.8125rem;
        }

        /* Desktop shows the full projected actions instead. */
        .dismissible-banner--critical.dismissible-banner--rest
          .dismissible-banner__primary {
          display: none;
        }

        .dismissible-banner__actions {
          order: 3;
          display: flex;
        }

        .dismissible-banner--expanded .dismissible-banner__actions {
          flex-basis: auto;
          padding-left: 0;
        }

        .dismissible-banner__toggle {
          order: 4;
          padding: 0 0.5rem;
        }
        .dismissible-banner__close {
          order: 5;
        }
        .dismissible-banner__more {
          order: 7;
        }

        /* Undo Tailwind's sr-only: the label is visible on desktop. */
        .dismissible-banner__toggle-label {
          position: static;
          width: auto;
          height: auto;
          padding: 0;
          margin: 0;
          overflow: visible;
          clip: auto;
          white-space: nowrap;
        }
      }
    `,
  ],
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
