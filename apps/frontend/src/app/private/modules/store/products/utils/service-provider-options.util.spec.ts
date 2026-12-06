import { HttpErrorResponse } from '@angular/common/http';
import {
  buildServiceProviderOptions,
  serviceProviderErrorMessage,
} from './service-provider-options.util';
import { ServiceProvider } from '../../reservations/interfaces/reservation.interface';

const provider = (id: number, is_active: boolean, display_name: string): ServiceProvider =>
  ({ id, store_id: 1, employee_id: null, user_id: null, is_active, display_name, sort_order: 0 }) as ServiceProvider;

describe('buildServiceProviderOptions (hotfix proveedores inactivos)', () => {
  const ana = provider(1, true, 'Ana');
  const luis = provider(2, false, 'Luis');

  it('el selector solo ofrece profesionales activos', () => {
    const options = buildServiceProviderOptions([ana, luis], []);

    expect(options.map((o) => o.label)).toEqual(['Ana']);
  });

  it('un profesional asignado que pasó a inactivo sigue en la lista marcado "Inactivo" para poder quitarlo', () => {
    const options = buildServiceProviderOptions([ana, luis], [luis]);

    expect(options.map((o) => o.value)).toEqual([1, 2]);
    expect(options[1].description).toBe('Inactivo');
    expect(options[0].description).toBeUndefined();
  });
});

describe('serviceProviderErrorMessage', () => {
  it('muestra el motivo real que devuelve el backend', () => {
    const err = new HttpErrorResponse({
      status: 409,
      error: {
        error_code: 'PROVIDER_INACTIVE_001',
        message: 'Ese profesional está inactivo. Actívalo en Profesionales para asignarlo.',
      },
    });

    expect(serviceProviderErrorMessage(err, 'No se pudo asignar el profesional')).toBe(
      'Ese profesional está inactivo. Actívalo en Profesionales para asignarlo.',
    );
  });

  it('sin motivo de negocio usa un texto claro, no "Error"', () => {
    expect(serviceProviderErrorMessage(new HttpErrorResponse({ status: 0 }), 'No se pudo asignar el profesional')).toBe(
      'No se pudo asignar el profesional',
    );
  });
});
