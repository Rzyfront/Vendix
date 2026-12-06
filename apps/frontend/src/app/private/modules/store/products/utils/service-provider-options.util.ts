import { MultiSelectorOption } from '../../../../../shared/components/multi-selector/multi-selector.component';
import {
  providerDisplayName,
  providerSubtitle,
} from '../../../../../shared/utils/provider-display-name';
import { extractApiError } from '../../../../../shared/utils/http-error.util';
import { ServiceProvider } from '../../reservations/interfaces/reservation.interface';

/** Label shown next to an assigned provider that was deactivated. */
export const INACTIVE_PROVIDER_LABEL = 'Inactivo';

/**
 * Options for the "Proveedores del Servicio" selector of the product form.
 *
 * Only active providers can be picked. A provider already assigned to the
 * service that was later deactivated stays in the options (marked "Inactivo")
 * so the selector keeps it selected and the user can remove it.
 */
export function buildServiceProviderOptions(
  allProviders: ServiceProvider[],
  assignedProviders: ServiceProvider[],
): MultiSelectorOption[] {
  const assignedIds = new Set(assignedProviders.map((p) => p.id));
  const options = new Map<number, ServiceProvider>();
  for (const p of allProviders) {
    if (p.is_active !== false || assignedIds.has(p.id)) options.set(p.id, p);
  }
  for (const p of assignedProviders) {
    if (!options.has(p.id)) options.set(p.id, p);
  }
  return [...options.values()].map((p) => {
    const subtitle = providerSubtitle(p);
    const description =
      p.is_active === false
        ? [INACTIVE_PROVIDER_LABEL, subtitle].filter(Boolean).join(' · ')
        : subtitle || undefined;
    return {
      value: p.id,
      label: providerDisplayName(p) || `Proveedor #${p.id}`,
      description,
    };
  });
}

/** Business reason of a rejected assign/remove, never a bare "Error". */
export function serviceProviderErrorMessage(err: unknown, fallback: string): string {
  return extractApiError(err).message || fallback;
}
