import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { AuthFacade } from '../store/auth/auth.facade';
import { ToastService } from '../../shared/components/toast/toast.service';

export const FISCAL_MANAGEMENT_PERMISSIONS = [
  'store:settings:fiscal_status:write',
  'organization:settings:fiscal_status:write',
];

/**
 * Roles trusted to run the fiscal wizard without the explicit permission.
 * `MenuFilterService` applies the same rule to the "Asistente fiscal" entry so
 * the sidebar and this guard never disagree.
 */
export const FISCAL_MANAGEMENT_TRUSTED_ROLES = ['owner', 'super_admin', 'STORE_OWNER', 'ORG_OWNER'];

const DENIED_MESSAGE =
  'Solicita al propietario activar el manejo fiscal en la organización.';

export const fiscalManagementGuard: CanActivateFn = () => {
  const authFacade = inject(AuthFacade);
  const router = inject(Router);
  const toast = inject(ToastService);

  if (
    authFacade.hasAnyRole(FISCAL_MANAGEMENT_TRUSTED_ROLES) ||
    authFacade.hasAnyPermission(FISCAL_MANAGEMENT_PERMISSIONS)
  ) {
    return true;
  }

  toast.info(DENIED_MESSAGE);
  router.navigateByUrl('/admin/fiscal');
  return false;
};
