import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import {
  VoiceUsageService,
  formatVoiceMinutes,
  voiceBalanceMessage,
} from '../../../../../../core/services/voice-usage.service';
import { DEFAULT_VOICE_MODE, type VoiceReadoutMode } from '../../../../../../core/services/voice-readout.types';
import { PanelVoiceSelectorComponent } from '../../../../../../shared/components/panel-voice-selector/panel-voice-selector.component';
import { VoiceModeSelectorComponent } from '../../../../../../shared/components/voice-mode-selector/voice-mode-selector.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SettingsEditorStore } from '../settings-editor.store';

/** QUI-1466 · La voz de toda la tienda, la de este equipo y lo que se ha gastado. */
@Component({
  selector: 'app-voice-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-4' },
  providers: [SettingsEditorStore],
  imports: [
    PanelVoiceSelectorComponent,
    SettingRowComponent,
    SettingsEditorComponent,
    SettingsGroupComponent,
    VoiceModeSelectorComponent,
  ],
  template: `
    <app-settings-editor label="Voz de toda la tienda">
      <ng-template #rows>
        <app-setting-row
          settingId="voz-tienda"
          name="Voz de toda la tienda"
          hint="La usan Vex, los avisos y la cocina en los equipos que no tengan la suya."
          layout="stacked"
        >
          <app-voice-mode-selector
            class="block w-full"
            ariaLabel="Voz de toda la tienda"
            [mode]="mode()"
            [showDeviceControls]="false"
            [showVolume]="false"
            [showTestButton]="false"
            (modeChange)="store.set('voice.default_mode', $event, defaultMode)"
          />
        </app-setting-row>
      </ng-template>
    </app-settings-editor>

    <app-settings-group label="Voz de este equipo" [titled]="false">
      <app-setting-row
        settingId="voz-equipo"
        name="Voz de este equipo"
        hint="Para Vex y los avisos en este navegador. Se guarda al elegirla. Cada pantalla de cocina elige la suya en Cocina."
        layout="stacked"
      >
        <app-panel-voice-selector class="block w-full" />
      </app-setting-row>
      <app-setting-row settingId="uso-voz" name="Voz gastada este mes" [hint]="balance()">
        <span class="text-sm font-semibold text-text-primary">{{ spent() }}</span>
      </app-setting-row>
    </app-settings-group>
  `,
})
export class VoiceEditor {
  protected readonly store = inject(SettingsEditorStore);
  private readonly usage = inject(VoiceUsageService);

  protected readonly defaultMode = DEFAULT_VOICE_MODE;
  protected readonly mode = computed(() =>
    this.store.value<VoiceReadoutMode>('voice.default_mode', DEFAULT_VOICE_MODE),
  );
  protected readonly balance = computed(() => {
    const usage = this.usage.usage();
    return usage ? voiceBalanceMessage(usage) : 'La voz del dispositivo no gasta.';
  });
  protected readonly spent = computed(() => {
    const usage = this.usage.usage();
    return usage ? formatVoiceMinutes(usage.used) : '—';
  });

  constructor() {
    void this.usage.load();
  }
}
