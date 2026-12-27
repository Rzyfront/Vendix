import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { randomUUID } from 'crypto';

import { RequestContextService } from '@common/context/request-context.service';

import { PayrollTestSetService } from './payroll-test-set.service';
import { PAYROLL_TEST_SET_QUEUE, PayrollTestSetJob } from './payroll-test-set.types';

/**
 * Single worker of the payroll test set. `maxStalledCount: 0` for the same
 * reason as `DianTestSetProcessor`: a job recovered after a restart would send
 * other documents by itself. `concurrency` lets one tenant wait for the DIAN
 * without stopping the rest.
 */
@Processor(PAYROLL_TEST_SET_QUEUE, {
  maxStalledCount: 0,
  lockDuration: 120_000,
  concurrency: 5,
})
export class PayrollTestSetProcessor extends WorkerHost {
  constructor(private readonly service: PayrollTestSetService) {
    super();
  }

  async process(job: Job<PayrollTestSetJob>): Promise<void> {
    const { context, config_id, settings } = job.data;
    await RequestContextService.runIsolated(
      {
        is_super_admin: context.is_super_admin ?? false,
        is_owner: context.is_owner ?? false,
        store_id: context.store_id,
        organization_id: context.organization_id,
        user_id: context.user_id,
        request_id: context.request_id ?? `queue-${randomUUID()}`,
      },
      () => this.service.advance({ config_id, settings }),
    );
  }
}
