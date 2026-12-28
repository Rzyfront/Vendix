import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';

import { PanelVoicePreferencesService } from '../../../core/services/panel-voice-preferences.service';
import { PanelVoiceTestService, type PanelVoiceTestAgent } from '../../../core/services/panel-voice-test.service';
import { VoiceModeSelectorComponent } from '../voice-mode-selector/voice-mode-selector.component';

/**
 * QUI-1466 · La voz de este equipo en el panel (Vex, Vexi y avisos), igual en
 * todas las pantallas. Se guarda al elegirla.
 */
@Component({
  selector: 'app-panel-voice-selector',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [VoiceModeSelectorComponent],
  template: `
    <app-voice-mode-selector
      [ariaLabel]="ariaLabel()"
      [mode]="voice.mode()"
      [inherited]="voice.inherited()"
      [storeMode]="voice.storeMode()"
      [voiceURI]="voice.voiceURI()"
      [rate]="voice.rate()"
      [volume]="voice.volume()"
      [testing]="test.testing()"
      [activeSource]="voice.activeSource()"
      [notice]="test.notice() ?? voice.fallbackNotice()"
      (modeChange)="voice.setMode($event)"
      (useStoreRequested)="voice.useStoreMode()"
      (voiceURIChange)="voice.setVoiceURI($event)"
      (rateChange)="voice.setRate($event)"
      (volumeChange)="voice.setVolume($event)"
      (testRequested)="test.test(agent())"
    />
  `,
})
export class PanelVoiceSelectorComponent {
  protected readonly voice = inject(PanelVoicePreferencesService);
  protected readonly test = inject(PanelVoiceTestService);

  readonly ariaLabel = input<string>('Voz de este equipo');
  /** Con quién se prueba la Voz de Vendix. */
  readonly agent = input<PanelVoiceTestAgent>('vex');
}
