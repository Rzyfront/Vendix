import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import { AuthFacade } from '../store/auth/auth.facade';
import { ToastService } from '../../shared/components/toast/toast.service';

const TRUSTED_ROLES = [
  'owner',
  'OWNER',
  'super_admin',
  'STORE_OWNER',
  'ORG_OWNER',
];

const DENIED_MESSAGE = 'Solo el propietario puede gestionar la suscripción.';

/** Whoever manages the plan: sees prices, top-ups and usage per person. */
export function canManageSubscription(
  auth: Pick<AuthFacade, 'isOwner' | 'hasAnyRole'>,
): boolean {
  return auth.isOwner() || auth.hasAnyRole(TRUSTED_ROLES);
}

export const subscriptionManagementGuard: CanActivateFn = () => {
  const authFacade = inject(AuthFacade);
  const router = inject(Router);
  const toast = inject(ToastService);

  if (canManageSubscription(authFacade)) {
    return true;
  }

  toast.info(DENIED_MESSAGE);
  router.navigateByUrl('/admin/dashboard');
  return false;
};
