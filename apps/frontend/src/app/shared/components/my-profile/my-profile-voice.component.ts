import { ChangeDetectionStrategy, Component } from '@angular/core';

import { PanelVoiceSelectorComponent } from '../panel-voice-selector/panel-voice-selector.component';

/**
 * How Vex reads aloud on this device. It is the same preference as in
 * Agentes IA (`PanelVoicePreferencesService`) and saves on every change.
 */
@Component({
  selector: 'app-my-profile-voice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [PanelVoiceSelectorComponent],
  template: `
    <h2 class="text-base font-semibold text-text-primary">Voz de Vex</h2>
    <p class="mb-3 text-xs text-text-secondary">En este equipo. Se guarda al elegirla.</p>
    <app-panel-voice-selector ariaLabel="Voz de Vex en este equipo" />
  `,
})
export class MyProfileVoiceComponent {}
