import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';

import { ResponseModule } from '@common/responses/response.module';
import { EncryptionService } from '@common/services/encryption.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { S3Module } from '@common/services/s3.module';

import { PrismaModule } from '../../../../prisma/prisma.module';
import { DianConfigService } from '../../invoicing/dian-config/dian-config.service';
import { InvoiceProviderModule } from '../../invoicing/providers/invoice-provider.module';
import { DianPayrollModule } from '../providers/dian-payroll/dian-payroll.module';
import { PayrollTestSetProcessor } from './payroll-test-set.processor';
import { PayrollTestSetRepollJob } from './payroll-test-set-repoll.job';
import { PayrollTestSetService } from './payroll-test-set.service';
import { StorePayrollTestSetController } from './store-payroll-test-set.controller';

/**
 * Test set of the electronic payroll. The queue, its worker and its re-poll
 * live only here; the organization, tenant-console and platform rails import
 * this module and add their own controller.
 */
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    S3Module,
    InvoiceProviderModule,
    DianPayrollModule,
    BullModule.registerQueue({ name: 'dian-payroll-test-set' }),
  ],
  controllers: [StorePayrollTestSetController],
  providers: [
    EncryptionService,
    FiscalScopeService,
    DianConfigService,
    PayrollTestSetService,
    PayrollTestSetProcessor,
    PayrollTestSetRepollJob,
  ],
  exports: [PayrollTestSetService],
})
export class PayrollTestSetModule {}
