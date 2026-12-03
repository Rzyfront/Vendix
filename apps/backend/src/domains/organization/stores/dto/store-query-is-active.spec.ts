import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AdminStoreQueryDto as OrgAdminStoreQueryDto, StoreQueryDto as OrgStoreQueryDto } from './index';
import {
  AdminStoreQueryDto as RealAdminStoreQueryDto,
  StoreQueryDto as RealStoreQueryDto,
} from '../../../store/stores/dto';

/**
 * QUI-1071: `?is_active=false` llegaba como `true` (el `@Type(() => Boolean)`
 * convertía la cadena "false" en `true`), así que el filtro «Inactiva» del
 * listado de tiendas no filtraba y devolvía todas.
 */
describe('Query DTO de tiendas · is_active (QUI-1071)', () => {
  // Mismas opciones que el ValidationPipe global (`main.ts`): la conversión
  // implícita ocurre ANTES del `@Transform`, y es justo lo que provocaba el bug.
  const toInstance = <T>(cls: new () => T, query: Record<string, unknown>) =>
    plainToInstance(cls, query, { enableImplicitConversion: true });

  // Los DTO que usa el panel de verdad (store/stores) y los de organization,
  // que comparten el mismo defecto.
  describe.each([
    ['store/stores StoreQueryDto', RealStoreQueryDto],
    ['store/stores AdminStoreQueryDto', RealAdminStoreQueryDto],
    ['organization StoreQueryDto', OrgStoreQueryDto],
    ['organization AdminStoreQueryDto', OrgAdminStoreQueryDto],
  ])('%s', (_name, cls) => {
    it('"false" llega como false', () => {
      expect((toInstance(cls, { is_active: 'false' }) as { is_active?: boolean }).is_active).toBe(false);
    });

    it('"true" llega como true', () => {
      expect((toInstance(cls, { is_active: 'true' }) as { is_active?: boolean }).is_active).toBe(true);
    });

    it('"0" llega como false y "1" como true', () => {
      expect((toInstance(cls, { is_active: '0' }) as { is_active?: boolean }).is_active).toBe(false);
      expect((toInstance(cls, { is_active: '1' }) as { is_active?: boolean }).is_active).toBe(true);
    });

    it('un booleano real se conserva', () => {
      expect((toInstance(cls, { is_active: false }) as { is_active?: boolean }).is_active).toBe(false);
    });

    it('sin parámetro queda indefinido (el servicio aplica su default)', () => {
      expect((toInstance(cls, {}) as { is_active?: boolean }).is_active).toBeUndefined();
    });

    it('un texto que no es booleano no pasa la validación', async () => {
      const dto = toInstance(cls, { is_active: 'quizá' });
      const errors = await validate(dto as object, { skipMissingProperties: true });
      expect(errors.some((e) => e.property === 'is_active')).toBe(true);
    });
  });
});
