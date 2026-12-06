import { serviceAgendaVisibility } from './service-agenda-visibility.util';

describe('serviceAgendaVisibility (QUI-1162)', () => {
  it('un servicio no agendable no muestra ninguna opción de agenda', () => {
    expect(serviceAgendaVisibility({ requiresBooking: false, pricingType: 'per_session', requiresStation: false })).toEqual({
      bookingMode: false,
      duration: false,
      arrivalTime: false,
      packagePlan: false,
      homeService: false,
      consultation: false,
      providers: false,
    });
  });

  it('un paquete no agendable tampoco muestra eventos, cupos ni itinerario', () => {
    const v = serviceAgendaVisibility({ requiresBooking: false, pricingType: 'package', requiresStation: false });
    expect(v.packagePlan).toBeFalse();
    expect(v.duration).toBeFalse();
  });

  it('un servicio no agendable cobrado por hora conserva la duración: es la base del precio', () => {
    const v = serviceAgendaVisibility({ requiresBooking: false, pricingType: 'per_hour', requiresStation: false });
    expect(v.duration).toBeTrue();
    expect(v.arrivalTime).toBeFalse();
    expect(v.bookingMode).toBeFalse();
    expect(v.providers).toBeFalse();
  });

  it('un servicio de estación sin reserva previa conserva la duración: la sesión en estación la usa para el fin y la tarifa', () => {
    for (const pricingType of ['per_session', 'per_hour', 'package', null]) {
      const v = serviceAgendaVisibility({ requiresBooking: false, pricingType, requiresStation: true });
      expect(v.duration).withContext(String(pricingType)).toBeTrue();
      expect(v.bookingMode).withContext(String(pricingType)).toBeFalse();
      expect(v.arrivalTime).withContext(String(pricingType)).toBeFalse();
      expect(v.homeService).withContext(String(pricingType)).toBeFalse();
      expect(v.consultation).withContext(String(pricingType)).toBeFalse();
      expect(v.providers).withContext(String(pricingType)).toBeFalse();
    }
  });

  it('un servicio agendable con estación sigue mostrando toda la agenda como hoy', () => {
    expect(serviceAgendaVisibility({ requiresBooking: true, pricingType: 'per_session', requiresStation: true })).toEqual({
      bookingMode: true,
      duration: true,
      arrivalTime: true,
      packagePlan: false,
      homeService: true,
      consultation: true,
      providers: true,
    });
  });

  it('un servicio agendable sigue mostrando toda la agenda como hoy', () => {
    expect(serviceAgendaVisibility({ requiresBooking: true, pricingType: 'per_session', requiresStation: false })).toEqual({
      bookingMode: true,
      duration: true,
      arrivalTime: true,
      packagePlan: false,
      homeService: true,
      consultation: true,
      providers: true,
    });
  });

  it('un paquete agendable sigue mostrando la sección de plan', () => {
    expect(serviceAgendaVisibility({ requiresBooking: true, pricingType: 'package', requiresStation: false }).packagePlan).toBeTrue();
  });
});
