import { Injectable, computed, inject } from '@angular/core';
import { Store } from '@ngrx/store';

import { selectStoreSettings } from '../store/auth/auth.selectors';
import { DEFAULT_VOICE_MODE, isVoiceReadoutMode, type VoiceReadoutMode } from './voice-readout.types';

/**
 * QUI-1466 · La voz elegida para toda la tienda (`settings.voice.default_mode`).
 * La usa cada equipo que no tenga la suya. Sin elegir, la del dispositivo.
 */
@Injectable({ providedIn: 'root' })
export class StoreVoiceModeService {
  private readonly settings = inject(Store, { optional: true })?.selectSignal?.(selectStoreSettings);

  readonly mode = computed<VoiceReadoutMode>(() => {
    const saved = (this.settings?.() as { voice?: { default_mode?: unknown } } | null | undefined)?.voice
      ?.default_mode;
    return isVoiceReadoutMode(saved) ? saved : DEFAULT_VOICE_MODE;
  });
}
