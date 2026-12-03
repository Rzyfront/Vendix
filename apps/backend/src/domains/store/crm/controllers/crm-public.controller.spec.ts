import 'reflect-metadata';
import { THROTTLER_LIMIT, THROTTLER_TTL } from '@nestjs/throttler/dist/throttler.constants';
import { CrmPublicController } from './crm-public.controller';

// Solo se lee metadata de decoradores: los servicios inyectados se sustituyen
// para no cargar su cadena de dependencias (correo, Prisma, etc.).
jest.mock('../services/crm-public.service', () => ({
  CrmPublicService: class {},
}));
jest.mock('@common/responses/response.service', () => ({
  ResponseService: class {},
}));

/**
 * QUI-741: el formulario público de contacto crea o actualiza un cliente y
 * notifica al dueño en cada envío, así que lleva un límite propio por IP
 * (5 por minuto) además del techo global. El GET de la landing no lo lleva.
 */
describe('CrmPublicController (límite por IP)', () => {
  const handler = (name: keyof CrmPublicController) =>
    CrmPublicController.prototype[name];

  it('limita POST contact a 5 peticiones por minuto por IP', () => {
    const fn = handler('submitContact');
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, fn)).toBe(5);
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, fn)).toBe(60_000);
  });

  it('deja GET landing solo con el límite global', () => {
    const fn = handler('getLanding');
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, fn)).toBeUndefined();
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, fn)).toBeUndefined();
  });
});
