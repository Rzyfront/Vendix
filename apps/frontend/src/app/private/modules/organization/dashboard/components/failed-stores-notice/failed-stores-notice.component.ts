import { Component, computed, input } from '@angular/core';

import { DismissibleBannerComponent } from '../../../../../../shared/components/dismissible-banner/dismissible-banner.component';

export const FAILED_STORES_BANNER_ID = 'org-dashboard-failed-stores';

/**
 * Organization dashboard notice: some stores could not be included in the
 * month's profit. Built on `app-dismissible-banner` so it keeps the 60px
 * resting cap on phones (store names behind "Ver más"), with `role="status"`.
 *
 * The data is important: the X hides it only for this browser session and
 * there is no "don't show again". The version is the notice text, so another
 * set of failed stores shows it again.
 */
@Component({
  selector: 'app-failed-stores-notice',
  standalone: true,
  imports: [DismissibleBannerComponent],
  template: `
    <app-dismissible-banner
      [bannerId]="bannerId"
      [version]="text()"
      [title]="title()"
      [detail]="text()"
      icon="alert-triangle"
      tone="warning"
      role="status"
      snooze="session"
      [allowForever]="false"
      closeLabel="Ocultar aviso de tiendas sin incluir"
    />
  `,
  styles: [
    `
      :host {
        display: block;
        border-radius: 0.5rem;
        overflow: hidden;
      }
    `,
  ],
})
export class FailedStoresNoticeComponent {
  readonly bannerId = FAILED_STORES_BANNER_ID;
  /** Number of stores left out of the profit. */
  readonly count = input.required<number>();
  /** Full explanation with the store names. */
  readonly text = input.required<string>();

  readonly title = computed(() =>
    this.count() === 1 ? 'Ganancia sin 1 tienda' : `Ganancia sin ${this.count()} tiendas`,
  );
}
