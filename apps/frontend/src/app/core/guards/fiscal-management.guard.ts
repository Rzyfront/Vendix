import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { AuthFacade } from '../store/auth/auth.facade';
import { ToastService } from '../../shared/components/toast/toast.service';
import { canManageFiscal } from '../models/fiscal-status.model';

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

  if (canManageFiscal(authFacade)) return true;

  // F3-R8: Operación fiscal opens in any fiscal state, so this never bounces.
  toast.info(DENIED_MESSAGE);
  router.navigateByUrl('/admin/fiscal');
  return false;
};
