import { Injectable } from '@nestjs/common';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';

/** Statuses the emission path accepts for an own-software DIAN configuration. */
const USABLE_STATUSES = ['testing', 'test_set_passed', 'enabled'] as const;

/**
 * Environment rule of real `/v1` emissions (I12), checked BEFORE the existing
 * services number anything: a `live` key emits only when the DIAN
 * configuration the emission WILL USE is `production`. A live key never
 * emits against habilitación.
 *
 * The configuration is picked exactly like `invoice-flow`
 * `resolveTransmissionConfigId` picks the one it sends with: own-software
 * `invoicing` configurations of the store's fiscal entity in a usable
 * status, the default one first, then the newest. That pick does not look at
 * `NODE_ENV` (only `dian-direct` `loadConfig` narrows to `production` later,
 * after the document was numbered), so neither does this check. So:
 *  - no production configuration at all → 409
 *    `API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG`;
 *  - a production configuration exists but the one the emission would use
 *    is habilitación (e.g. the habilitación one is the default, or the
 *    newest) → 409 `API_V1_LIVE_KEY_TEST_CONFIG_IN_USE`.
 *
 * Only `own_software` is considered because it is the only mode the core
 * emits with: a store with a `technological_provider` configuration is
 * refused here (409 `API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG`) before the core
 * would refuse it (`INVOICING_PROVIDER_002` on a production runtime).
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

  /**
   * `configuration_type` is the DIAN habilitación of the document: `invoicing`
   * for invoices and their notes, `support_document` for support documents
   * and their adjustment notes (same mapping as `invoice-flow`
   * `configurationType`).
   */
  async assertCanEmit(
    principal: Pick<ApiKeyPrincipal, 'environment' | 'store_id' | 'organization_id'>,
    /**
     * `payroll`: the electronic payroll configuration `DianPayrollProvider`
     * sends with.
     */
    configuration_type: 'invoicing' | 'support_document' | 'payroll' = 'invoicing',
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
          configuration_type,
          operation_mode: 'own_software',
          enablement_status: { in: [...USABLE_STATUSES] },
        },
        orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
        select: { environment: true },
      });
    if (!configs.some((c) => c.environment === 'production')) {
      throw new VendixHttpException(
        ErrorCodes.API_V1_LIVE_KEY_NO_PRODUCTION_CONFIG,
      );
    }
    // The first one is the configuration the emission would sign and send with.
    if (configs[0].environment !== 'production') {
      throw new VendixHttpException(
        ErrorCodes.API_V1_LIVE_KEY_TEST_CONFIG_IN_USE,
      );
    }
  }
}
