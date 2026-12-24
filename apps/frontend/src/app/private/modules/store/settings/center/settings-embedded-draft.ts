import { inject } from '@angular/core';

import { EMBEDDED_FRAME } from '../../../../../shared/components/sticky-header/embedded-frame.token';
import { type SettingsDraft, SettingsDraftService } from './settings-draft.service';

/**
 * QUI-1228 (S4) · A module screen that also opens in Configuración: there it
 * saves with the common bar; in its module it keeps its own button. Call it in
 * an injection context. `true` = shown in Configuración.
 */
export function registerEmbeddedDraft(draft: SettingsDraft): boolean {
  const embedded = inject(EMBEDDED_FRAME, { optional: true }) === true;
  if (embedded) inject(SettingsDraftService).register(draft);
  return embedded;
}
