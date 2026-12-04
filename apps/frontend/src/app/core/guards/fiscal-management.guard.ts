import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { AuthFacade } from '../store/auth/auth.facade';
import { ToastService } from '../../shared/components/toast/toast.service';
import {
  FISCAL_MANAGEMENT_TRUSTED_ROLES,
  fiscalManagementPermissionFor,
} from '../models/fiscal-status.model';

const DENIED_MESSAGE =
  'Solicita al propietario activar el manejo fiscal en la organización.';

/**
 * Wizard routes: a trusted role, or the fiscal management permission of the
 * current app (store permission in STORE_ADMIN, organization permission in
 * ORG_ADMIN), the one its fiscal-status endpoints check.
 */
export const fiscalManagementGuard: CanActivateFn = () => {
  const authFacade = inject(AuthFacade);
  const router = inject(Router);
  const toast = inject(ToastService);

  if (
    authFacade.hasAnyRole([...FISCAL_MANAGEMENT_TRUSTED_ROLES]) ||
    authFacade.hasPermission(fiscalManagementPermissionFor(authFacade.selectedAppType()))
  ) {
    return true;
  }

  toast.info(DENIED_MESSAGE);
  router.navigateByUrl('/admin/fiscal');
  return false;
};
