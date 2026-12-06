import 'reflect-metadata';
import { THROTTLER_LIMIT, THROTTLER_TTL } from '@nestjs/throttler/dist/throttler.constants';
import { LandingPagePublicController } from './landing-page-public.controller';

// Solo se lee metadata de decoradores: los servicios inyectados se sustituyen
// para no cargar su cadena de dependencias (correo, Prisma, etc.).
jest.mock('./landing-lead.service', () => ({ LandingLeadService: class {} }));
jest.mock('@common/responses/response.service', () => ({
  ResponseService: class {},
}));

/**
 * QUI-741: `POST lead` reutiliza `CrmPublicService.submitContact` (crea el
 * cliente y notifica al dueño), así que lleva el mismo límite por IP que
 * `POST /ecommerce/crm/contact`. El GET público queda con el límite global.
 */
describe('LandingPagePublicController (límite por IP)', () => {
  const handler = (name: keyof LandingPagePublicController) =>
    LandingPagePublicController.prototype[name];

  it('limita POST lead a 5 peticiones por minuto por IP', () => {
    const fn = handler('lead');
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, fn)).toBe(5);
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, fn)).toBe(60_000);
  });

  it('deja GET solo con el límite global', () => {
    const fn = handler('get');
    expect(Reflect.getMetadata(`${THROTTLER_LIMIT}default`, fn)).toBeUndefined();
    expect(Reflect.getMetadata(`${THROTTLER_TTL}default`, fn)).toBeUndefined();
  });
});
