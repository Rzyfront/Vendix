import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { PanelVoicePreferencesService } from '../../../core/services/panel-voice-preferences.service';
import { PanelVoiceTestService } from '../../../core/services/panel-voice-test.service';
import { VoiceModeSelectorComponent } from '../voice-mode-selector/voice-mode-selector.component';

/**
 * How Vex reads aloud on this device. It is the same preference as in
 * Agentes IA (`PanelVoicePreferencesService`) and saves on every change.
 */
@Component({
  selector: 'app-my-profile-voice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [VoiceModeSelectorComponent],
  template: `
    <h2 class="text-base font-semibold text-text-primary">Voz de Vex</h2>
    <p class="mb-3 text-xs text-text-secondary">En este equipo. Se guarda al elegirla.</p>
    <app-voice-mode-selector
      ariaLabel="Voz de Vex en este equipo"
      [mode]="voice.mode()"
      [voiceURI]="voice.voiceURI()"
      [rate]="voice.rate()"
      [volume]="voice.volume()"
      [testing]="test.testing()"
      [activeSource]="voice.activeSource()"
      [notice]="test.notice() ?? voice.fallbackNotice()"
      (modeChange)="voice.setMode($event)"
      (voiceURIChange)="voice.setVoiceURI($event)"
      (rateChange)="voice.setRate($event)"
      (volumeChange)="voice.setVolume($event)"
      (testRequested)="test.test('vex')"
    />
  `,
})
export class MyProfileVoiceComponent {
  protected readonly voice = inject(PanelVoicePreferencesService);
  protected readonly test = inject(PanelVoiceTestService);
}
