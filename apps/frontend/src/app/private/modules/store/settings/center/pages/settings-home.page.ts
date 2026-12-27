import { ChangeDetectionStrategy, Component } from '@angular/core';

import { SettingsSectionsBrowserComponent } from '../components/settings-sections-browser.component';

/** `/admin/configuracion`: search and sections. On a phone it is the way in. */
@Component({
  selector: 'app-settings-home-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [SettingsSectionsBrowserComponent],
  template: `
    <h1 class="mb-4 text-lg font-bold text-text-primary">Configuración</h1>
    <app-settings-sections-browser />
  `,
})
export class SettingsHomePage {}
