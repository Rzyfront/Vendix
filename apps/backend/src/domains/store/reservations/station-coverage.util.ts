import { Prisma } from '@prisma/client';

/**
 * Hotfix (STATION_012, 9-dic) — the single rule for "a station that can take this
 * service": active, of the store, capacity 1 and offering the service. It is the
 * same filter `ServiceAllocationCoordinator.pickStation` applies before the
 * provider and the time slot.
 */
export function stationsServingProductWhere(storeId: number, productId: number): Prisma.service_stationsWhereInput {
  return {
    store_id: storeId,
    status: 'active',
    capacity: 1,
    service_station_services_station_fkey: { some: { product_id: productId } },
  };
}

/**
 * Providers linked to at least one station that can take the service. For a
 * service that requires a station, a provider outside every such station can
 * never be allocated (`pickStation` demands the provider link), so booking lists
 * must not offer them. Read by the booking provider lists (`ProvidersService.getProvidersForService`
 * with `bookableOnly`) and by `AvailabilityService.getAvailableProvidersForSlot` (auto-assignment,
 * "who is free", slot check). Slots of station services already list station providers only.
 */
export function providersAtServingStationWhere(storeId: number, productId: number): Prisma.service_providersWhereInput {
  return {
    service_station_providers_provider_fkey: {
      some: { store_id: storeId, station: { is: stationsServingProductWhere(storeId, productId) } },
    },
  };
}
