import { Injectable } from '@nestjs/common';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';

/** Statuses the emission path accepts for an own-software DIAN configuration. */
const USABLE_STATUSES = ['testing', 'test_set_passed', 'enabled'] as const;

/**
 * Environment rule of `/v1` emissions (I12, P26), checked BEFORE the existing
 * services number anything:
 *
 *  - a `live` key emits only when the store has a DIAN configuration in
 *    `production`; otherwise 409 `API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG`
 *    (a live key never emits against habilitación);
 *  - a `test` key against a store whose DIAN configuration is in production:
 *    409 `API_V1_TEST_KEY_PRODUCTION_CONFIG`, never rerouted;
 *  - any other `test` emission: 409 `API_V1_TEST_EMISSION_UNAVAILABLE`.
 *
 * Why test keys do not emit yet (BLOQUEO P26, see the F-B report): numbering
 * ranges are chosen by accounting entity and document type, not by DIAN
 * environment, and numbering happens before the configuration is resolved;
 * and on the production runtime the DIAN provider only loads `production`
 * configurations. A test emission would consume the production series, so
 * this service refuses it until the emission path can separate them.
 *
 * Payment (S16/K10) is not checked here: `PlanEmissionGateService` already
 * runs inside the services `/v1` calls.
 */
@Injectable()
export class ApiV1FiscalEnvironmentService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  async assertCanEmit(
    principal: Pick<ApiKeyPrincipal, 'environment' | 'store_id' | 'organization_id'>,
  ): Promise<void> {
    const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({
      organization_id: principal.organization_id,
      store_id: principal.store_id,
    });
    const configs: Array<{ environment: string }> =
      await this.prisma.dian_configurations.findMany({
        where: {
          organization_id: principal.organization_id,
          accounting_entity_id: entity.id,
          configuration_type: 'invoicing',
          operation_mode: 'own_software',
          enablement_status: { in: [...USABLE_STATUSES] },
        },
        select: { environment: true },
      });
    const hasProduction = configs.some((c) => c.environment === 'production');
    const hasTest = configs.some((c) => c.environment === 'test');

    if (principal.environment === 'test') {
      if (hasProduction && !hasTest) {
        throw new VendixHttpException(
          ErrorCodes.API_V1_TEST_KEY_PRODUCTION_CONFIG,
        );
      }
      throw new VendixHttpException(
        ErrorCodes.API_V1_TEST_EMISSION_UNAVAILABLE,
      );
    }
    if (!hasProduction) {
      throw new VendixHttpException(
        ErrorCodes.API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG,
      );
    }
  }
}
