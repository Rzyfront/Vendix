import { ChangeDetectionStrategy, Component, computed, inject, model } from '@angular/core';
import { Router } from '@angular/router';

import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { SETTINGS_CENTER_ROUTE } from '../settings-center.constant';
import { SettingsSectionsBrowserComponent } from './settings-sections-browser.component';

/** The sections of Configuración, opened from the sidebar (P9: third menu form). */
@Component({
  selector: 'app-settings-sections-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalComponent, SettingsSectionsBrowserComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="Configuración"
      size="lg"
      [closeOnBackdrop]="true"
      [fullScreenOnMobile]="true"
    >
      <!-- Inside the condition so every opening starts with an empty search. -->
      @if (isOpen()) {
        <app-settings-sections-browser [activeSection]="activeSection()" (navigated)="isOpen.set(false)" />
      }
    </app-modal>
  `,
})
export class SettingsSectionsModalComponent {
  private readonly router = inject(Router);

  readonly isOpen = model(false);

  protected readonly activeSection = computed(() => {
    if (!this.isOpen()) return null;
    const [path] = this.router.url.split(/[?#]/);
    return path.startsWith(`${SETTINGS_CENTER_ROUTE}/`)
      ? path.slice(SETTINGS_CENTER_ROUTE.length + 1).split('/')[0]
      : null;
  });
}
