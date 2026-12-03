import { Injectable } from '@nestjs/common';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';

/** Statuses the emission path accepts for an own-software DIAN configuration. */
const USABLE_STATUSES = ['testing', 'test_set_passed', 'enabled'] as const;

/**
 * Environment rule of real `/v1` emissions (I12), checked BEFORE the existing
 * services number anything: a `live` key emits only when the store has a DIAN
 * configuration in `production`; otherwise 409
 * `API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG` (a live key never emits against
 * habilitación).
 *
 * Test keys never get here: they only get simulations (P26, decision of
 * 3-dic, `ApiV1TestModeService`), so the core never numbers, stores nor sends
 * anything for them. Reaching this with a test key is a programming error.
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
    if (principal.environment !== 'live') {
      throw new Error('Test keys are simulated (P26): they never reach the real emission.');
    }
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
    if (!hasProduction) {
      throw new VendixHttpException(
        ErrorCodes.API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG,
      );
    }
  }
}
