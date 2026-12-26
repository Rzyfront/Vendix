import { DestroyRef, inject, type Signal } from '@angular/core';
import type { CanDeactivateFn } from '@angular/router';
import { DialogService, UNSAVED_CHANGES_DIALOG } from '../../../../../../shared/components/dialog/dialog.service';

/** An editor page the guard can ask whether it has unsaved changes. */
export interface UnsavedChangesAware {
  hasUnsavedChanges(): boolean;
  /**
   * True while the editor itself moves to another URL of the same editor
   * (the first save of a new email gives it its address): that navigation
   * keeps the page and its edits, so it must not ask.
   */
  isNavigatingInternally?(): boolean;
}

/**
 * QUI-1199 (S6) · Leaving an editor of Configuración → Plantillas with
 * unsaved changes asks first (inside the app: links, back button, tabs).
 */
export const unsavedChangesGuard: CanDeactivateFn<UnsavedChangesAware> = (editor) => {
  if (!editor?.hasUnsavedChanges() || editor.isNavigatingInternally?.()) return true;
  return inject(DialogService).confirm({
    title: 'Salir sin guardar',
    message: 'Hay cambios sin guardar en la plantilla. Si sales, se perderán.',
    confirmText: 'Salir sin guardar',
    cancelText: 'Seguir editando',
    confirmVariant: 'danger',
  }, UNSAVED_CHANGES_DIALOG);
};

/**
 * The same warning when the person closes or reloads the tab: the browser
 * shows its own «¿Salir del sitio?» while `dirty` is true. Call it in an
 * injection context; the listener goes away with the component.
 */
export function warnOnUnload(dirty: Signal<boolean>): void {
  const listener = (event: BeforeUnloadEvent) => {
    if (!dirty()) return;
    event.preventDefault();
    // Older browsers still need a value to show the dialog.
    event.returnValue = '';
  };
  window.addEventListener('beforeunload', listener);
  inject(DestroyRef).onDestroy(() => window.removeEventListener('beforeunload', listener));
}
