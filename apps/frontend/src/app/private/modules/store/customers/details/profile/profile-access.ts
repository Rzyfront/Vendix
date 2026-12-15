import type { AuthFacade } from '../../../../../../core/store/auth/auth.facade';

type AuthAccess = Pick<AuthFacade, 'isOwner' | 'hasPermission' | 'storeIndustries' | 'isHospitality'>;

/**
 * QUI-1219 r5 H3 · who sees invoices and bookings in the profile. The
 * Facturas/Reservas tabs and the timeline filters share these rules, so a
 * filter is never offered for data its tab hides.
 */
export function canReadProfileInvoices(auth: AuthAccess): boolean {
  return auth.isOwner() || auth.hasPermission('invoicing:read');
}

/** Same rule as the Reservas tab: reservations permission, or a service/hospitality store. */
export function offersProfileBookings(auth: AuthAccess): boolean {
  return (
    auth.isOwner() ||
    auth.hasPermission('store:reservations:read') ||
    auth.storeIndustries().includes('service') ||
    auth.isHospitality()
  );
}
