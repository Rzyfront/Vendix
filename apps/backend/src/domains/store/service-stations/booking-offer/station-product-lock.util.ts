import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

interface StationReader {
  service_stations: { findFirst: (args: any) => Promise<{ name: string } | null> };
}

/** The one message every door of Productos (form, bulk, import, images, Vex) answers with. */
export function stationProductLocked(stationName: string): VendixHttpException {
  return new VendixHttpException(
    ErrorCodes.STATION_PRODUCT_LOCKED_001,
    `Este servicio es de la estación «${stationName}» y se actualiza solo. Edítalo desde Estaciones de Servicio.`,
  );
}

/**
 * QUI-1413: the service a station keeps for its bookings is changed only from the station. Only services that
 * need a station can be one, so any other product costs no query.
 */
export async function assertNotStationProduct(
  prisma: StationReader,
  product: { id: number; requires_station?: boolean | null } | null | undefined,
): Promise<void> {
  if (!product?.requires_station) return;
  const station = await prisma.service_stations.findFirst({
    where: { booking_product_id: product.id },
    select: { name: true },
    orderBy: { id: 'asc' },
  });
  if (station) throw stationProductLocked(station.name);
}
