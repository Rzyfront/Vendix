import { ValidationPipe } from '@nestjs/common';
import {
  AdminStoreQueryDto as OrgAdminStoreQueryDto,
  StoreQueryDto as OrgStoreQueryDto,
} from '../../domains/organization/stores/dto';
import {
  AdminStoreQueryDto,
  StoreQueryDto,
} from '../../domains/store/stores/dto';
import { OrgLocationQueryDto } from '../../domains/organization/inventory/locations/dto/org-location-query.dto';
import { LocationQueryDto } from '../../domains/store/inventory/locations/dto/location-query.dto';
import { LoginAttemptsQueryDto } from '../../domains/organization/login-attempts/dto';
import { PartnerPlanQueryDto } from '../../domains/organization/reseller/partner-plans/dto/partner-plan-query.dto';
import { PurchasesBySupplierQueryDto } from '../../domains/store/analytics/dto/analytics-query.dto';
import { DispatchVehiculosQueryDto } from '../../domains/store/analytics/dto/dispatch-report-query.dto';

/**
 * QUI-742 — cada DTO de `@Query()` con un filtro booleano, contra el
 * ValidationPipe REAL (mismas `transformOptions` que `main.ts`).
 *
 * Con `@Type(() => Boolean)` + `enableImplicitConversion`, `?campo=false`
 * llegaba como `true` (`Boolean('false') === true`). Un `plainToInstance`
 * aislado no lleva la conversión implícita y da verde con el código roto.
 * `ProductQueryDto` tiene su propio spec en `domains/store/products/dto`.
 */
describe('Filtros booleanos de query por DTO (QUI-742, ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });

  // [endpoint, clase, campo]
  const cases: Array<[string, new () => object, string]> = [
    ['GET organization/stores', OrgStoreQueryDto, 'is_active'],
    ['AdminStoreQueryDto (organization)', OrgAdminStoreQueryDto, 'is_active'],
    ['GET store/stores', StoreQueryDto, 'is_active'],
    ['GET superadmin/stores', AdminStoreQueryDto, 'is_active'],
    ['GET organization/inventory/locations', OrgLocationQueryDto, 'is_active'],
    ['GET store/inventory/locations', LocationQueryDto, 'is_active'],
    ['GET organization/login-attempts', LoginAttemptsQueryDto, 'success'],
    ['GET organization/reseller/plans', PartnerPlanQueryDto, 'is_active'],
    [
      'GET store/analytics/purchases/by-supplier',
      PurchasesBySupplierQueryDto,
      'include_zero',
    ],
    [
      'GET store/analytics/dispatch/vehiculos',
      DispatchVehiculosQueryDto,
      'is_active',
    ],
  ];

  describe.each(cases)('%s → %p.%s', (_endpoint, metatype, field) => {
    const transform = (payload: Record<string, unknown>) =>
      pipe.transform(payload, { type: 'query', metatype }) as Promise<
        Record<string, unknown>
      >;

    it("'false' llega como false (antes llegaba invertido)", async () => {
      const result = await transform({ [field]: 'false' });
      expect(result[field]).toBe(false);
    });

    it("'true' llega como true", async () => {
      const result = await transform({ [field]: 'true' });
      expect(result[field]).toBe(true);
    });

    it('omitido no filtra (undefined)', async () => {
      const result = await transform({});
      expect(result[field]).toBeUndefined();
    });

    it('rechaza un valor que no es true/false', async () => {
      await expect(transform({ [field]: 'quizas' })).rejects.toMatchObject({
        status: 400,
      });
    });
  });
});
