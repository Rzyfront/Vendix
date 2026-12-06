/**
 * QUI-1167 — single usage rule of a service station, shared by every channel
 * (Asignar / data collection, agenda, POS and online store).
 *
 * - Service: required unless the station is marked `service_optional`.
 * - Provider: required only when the station has active staff AND either the station
 *   does not allow working without a provider, or the chosen service itself demands one
 *   (`booking_mode = provider_required`). A station without staff never asks for one
 *   (behavior before QUI-1167).
 */
export interface StationUsageRules {
  /** A service must be chosen to open or book the station. */
  service_required: boolean;
  /** A provider must be chosen when no service is chosen (or the service does not demand one). */
  provider_required: boolean;
  /** The station has active staff, so a service that demands a provider still needs one. */
  has_active_providers: boolean;
}

export interface StationUsageFlags {
  service_optional?: boolean | null;
  provider_optional?: boolean | null;
}

export function resolveStationUsageRules(
  station: StationUsageFlags,
  context: { hasActiveProviders: boolean },
): StationUsageRules {
  return {
    service_required: !station.service_optional,
    provider_required: context.hasActiveProviders && !station.provider_optional,
    has_active_providers: context.hasActiveProviders,
  };
}

/** Whether a provider must be chosen for this station, given the chosen service (if any). */
export function stationNeedsProvider(
  rules: StationUsageRules,
  service?: { booking_mode?: string | null } | null,
): boolean {
  if (!rules.has_active_providers) return false;
  if (rules.provider_required) return true;
  return service?.booking_mode === 'provider_required';
}
