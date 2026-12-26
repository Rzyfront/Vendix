import { inject } from '@angular/core';
import type { CanDeactivateFn } from '@angular/router';

import { DialogService, UNSAVED_CHANGES_DIALOG } from '../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { SettingsDraftService } from './settings-draft.service';

/**
 * Leaving a section with unsaved changes asks: save, leave without saving, or
 * stay (closing the dialog). A failed save also stays; an invalid value says why.
 */
export const settingsLeaveGuard: CanDeactivateFn<unknown> = async () => {
  const drafts = inject(SettingsDraftService);
  const dialog = inject(DialogService);
  const toast = inject(ToastService);
  if (!drafts.dirty()) return true;

  const choice = await dialog.confirmChoice({
    title: 'Cambios sin guardar',
    message: '¿Quieres guardarlos antes de salir?',
    confirmText: 'Guardar',
    cancelText: 'Salir sin guardar',
  }, UNSAVED_CHANGES_DIALOG);
  if (choice === 'dismiss') return false;
  if (choice === 'confirm') {
    if (!drafts.valid()) {
      toast.warning('Corrige los datos marcados para guardar');
      return false;
    }
    return drafts.save();
  }
  drafts.discard();
  return true;
};
