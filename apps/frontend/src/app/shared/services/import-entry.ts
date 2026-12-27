import { Signal, computed, inject } from '@angular/core';

import { AuthFacade } from '../../core/store/auth/auth.facade';
import type { DropdownAction } from '../components/options-dropdown/options-dropdown.interfaces';
import {
  IMPORT_PERMISSIONS,
  IMPORT_TARGET_MOVEMENTS,
  type ImportTargetKey,
  importCanLoad,
} from '../constants/imports-contract';
import { ImportLauncher } from './import-launcher.service';

/** «Importar» of the options menu of a list (ODD §14.2): same name and icon everywhere. */
export const IMPORT_MENU_ACTION: Readonly<DropdownAction> = {
  label: 'Importar',
  icon: 'upload-cloud',
  action: 'import',
};

/** §5.5, column «Cargar»: may this person load `target` with at least one movement? */
export function importCanLoadTarget(target: ImportTargetKey, granted: readonly string[]): boolean {
  return IMPORT_TARGET_MOVEMENTS[target].some((movement) => importCanLoad(target, movement, granted));
}

export interface ImportEntry {
  /** The module launches the importer in this phase and the person may use and load it. */
  readonly visible: Signal<boolean>;
  open(): void;
}

/**
 * «Importar» of one module (ODD §2.4, §5.5). Call it in an injection context.
 * It only decides what the screen offers: the server checks every permission.
 *
 * `own` is the permission of this list when several share the target: POP and
 * Remisiones both take document lines, each with its own (§5.5).
 */
export function injectImportEntry(target: ImportTargetKey, own?: string): ImportEntry {
  const launcher = inject(ImportLauncher);
  const auth = inject(AuthFacade);
  return {
    visible: computed(() => {
      // Off in this phase: the module stays as always, without reading the session.
      if (!launcher.canOpen(target)) return false;
      const granted = auth.userPermissions();
      return (
        granted.includes(IMPORT_PERMISSIONS.use) &&
        importCanLoadTarget(target, granted) &&
        (own === undefined || granted.includes(own))
      );
    }),
    open: () => void launcher.open({ target }),
  };
}
