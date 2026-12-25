import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';

import { IMPORT_ENABLED_SCOPE } from '../constants/import-decisions';
import type { ImportTargetKey, MovementKind } from '../constants/imports-contract';
import {
  IMPORTS_BASE_ROUTE,
  buildImportReturn,
} from '../../private/modules/store/settings/imports/constants/import-return';

export interface ImportLaunchOptions {
  /** Module the «Importar» button belongs to (the «Desde: …» hint). */
  target: ImportTargetKey;
  movement?: MovementKind;
  /** Opened from the organization panel (SP33): its list is not a screen of this store, so there is no way back to it. */
  fromOrganization?: boolean;
}

/**
 * The only way a module opens «Importación inteligente» (ODD §14.2): no list
 * builds the URL. It keeps the list path plus only the allowed query params
 * (`IMPORT_RETURN_QUERY_ALLOWLIST`; never `search` or other free text, which
 * may carry personal data) as `return`, and goes to
 * `/admin/settings/imports/new?context=<target>&return=<ruta>`.
 */
@Injectable({ providedIn: 'root' })
export class ImportLauncher {
  private readonly router = inject(Router);

  /** `true` when lists of this module may show «Importar» in this phase (§16.1). */
  canOpen(target: ImportTargetKey): boolean {
    return IMPORT_ENABLED_SCOPE.launch_targets.includes(target);
  }

  /** Resolves `false` without navigating when the module does not launch the importer yet. */
  open(options: ImportLaunchOptions): Promise<boolean> {
    if (!this.canOpen(options.target)) return Promise.resolve(false);
    const returnTo = options.fromOrganization ? null : buildImportReturn(this.router.parseUrl(this.router.url));
    return this.router.navigate([IMPORTS_BASE_ROUTE, 'new'], {
      queryParams: {
        context: options.target,
        movement: options.movement ?? undefined,
        return: returnTo ?? undefined,
      },
    });
  }
}
