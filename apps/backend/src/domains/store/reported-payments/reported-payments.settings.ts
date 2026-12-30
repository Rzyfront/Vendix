import type { ReportedPaymentsSettings } from '../settings/interfaces/store-settings.interface';

/** «Los meseros pueden avisar pagos»: apagado y para el rol Mesero mientras no se guarde nada. */
export function resolveReportedPayments(saved: unknown): Required<ReportedPaymentsSettings> {
  const value = (saved ?? {}) as ReportedPaymentsSettings;
  return {
    enabled: value.enabled === true,
    roles: Array.isArray(value.roles) ? value.roles.filter((role) => typeof role === 'string') : ['waiter'],
  };
}

/** No da permiso de cobro: solo dice quién ve «Avisar pago». */
export function rolesCanReport(saved: unknown, roles: readonly string[] | null | undefined): boolean {
  const { enabled, roles: allowed } = resolveReportedPayments(saved);
  if (!enabled) return false;
  const mine = new Set((roles ?? []).map((role) => String(role).toLowerCase()));
  return allowed.some((role) => mine.has(role.toLowerCase()));
}
