import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RequestContextService } from '@common/context/request-context.service';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { PayrollTestSetService } from './payroll-test-set.service';
import type { PayrollTestSetState } from './payroll-test-set.types';

/**
 * Follows the payroll test sets that are waiting for the DIAN: asks again and,
 * once it answers, sends what is left. Stops by itself on a rejection.
 */
@Injectable()
export class PayrollTestSetRepollJob {
  private readonly logger = new Logger(PayrollTestSetRepollJob.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly service: PayrollTestSetService,
  ) {}

  @Cron('5-59/10 * * * *')
  async handleRepoll(): Promise<void> {
    const configs = await this.prisma.withoutScope().dian_configurations.findMany({
      where: {
        configuration_type: 'payroll',
        environment: 'test',
        enablement_status: 'testing',
      },
      select: {
        id: true,
        organization_id: true,
        store_id: true,
        last_test_result: true,
      },
    });

    for (const config of configs) {
      const state = config.last_test_result as unknown as PayrollTestSetState | null;
      if (state?.kind !== 'payroll' || !state.auto_continue) continue;
      try {
        await RequestContextService.run(
          {
            organization_id: config.organization_id,
            store_id: config.store_id ?? undefined,
            is_super_admin: true,
            is_owner: false,
            roles: ['super_admin'],
            permissions: [],
            app_type: 'VENDIX_ADMIN',
          },
          () => this.service.enqueue(config.id),
        );
      } catch (error: any) {
        this.logger.error(
          `No se pudo consultar el set de nómina config=${config.id}: ${error?.message}`,
        );
      }
    }
  }
}
