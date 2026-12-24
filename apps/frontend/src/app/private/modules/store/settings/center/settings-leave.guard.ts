import { inject } from '@angular/core';
import type { CanDeactivateFn } from '@angular/router';

import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { SettingsDraftService } from './settings-draft.service';

/**
 * Leaving a section with unsaved changes asks: save, leave without saving, or
 * stay (closing the dialog). A failed save also stays.
 */
export const settingsLeaveGuard: CanDeactivateFn<unknown> = async () => {
  const drafts = inject(SettingsDraftService);
  const dialog = inject(DialogService);
  if (!drafts.dirty()) return true;

  const choice = await dialog.confirmChoice({
    title: 'Cambios sin guardar',
    message: '¿Quieres guardarlos antes de salir?',
    confirmText: 'Guardar',
    cancelText: 'Salir sin guardar',
  });
  if (choice === 'dismiss') return false;
  if (choice === 'confirm') return drafts.save();
  drafts.discard();
  return true;
};
