/**
 * QUI-1162 — which agenda options the service configuration shows.
 *
 * A service that is not bookable («Requiere reserva previa» off) is sold as a
 * normal item, so none of its agenda options are shown: booking mode, duration,
 * arrival time, package events/capacity/itinerary, home service, consultation
 * and providers. The controls keep their values, so turning the booking back on
 * shows them again as they were.
 *
 * The one exception is the duration of a per-hour service: it is the base of
 * its price (price per hour × hours), not an agenda option.
 */
export interface ServiceAgendaVisibilityInput {
  requiresBooking: boolean;
  pricingType: string | null;
}

export interface ServiceAgendaVisibility {
  /** «Modo de reserva»: with a professional or free booking. */
  bookingMode: boolean;
  /** «Duración» block. */
  duration: boolean;
  /** «Hora de llegada» of a day-long service. */
  arrivalTime: boolean;
  /** «Paquete / eventos» and «Itinerario»: events, capacity and departures. */
  packagePlan: boolean;
  /** «A domicilio»: only read by the booking flow. */
  homeService: boolean;
  /** «Es consulta médica/estética»: its templates are filled per appointment. */
  consultation: boolean;
  /** «Proveedores del Servicio» and «Configurar horarios y disponibilidad». */
  providers: boolean;
}

export function serviceAgendaVisibility(input: ServiceAgendaVisibilityInput): ServiceAgendaVisibility {
  const bookable = input.requiresBooking === true;
  return {
    bookingMode: bookable,
    duration: bookable || input.pricingType === 'per_hour',
    arrivalTime: bookable,
    packagePlan: bookable && input.pricingType === 'package',
    homeService: bookable,
    consultation: bookable,
    providers: bookable,
  };
}
