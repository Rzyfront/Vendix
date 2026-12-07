import { Module } from '@nestjs/common';
import { ResponseModule } from '../../../common/responses/response.module';
import { PayrollSettlementAuditController } from './payroll-settlement-audit.controller';
import { PayrollSettlementAuditService } from './payroll-settlement-audit.service';

@Module({
  imports: [ResponseModule],
  controllers: [PayrollSettlementAuditController],
  providers: [PayrollSettlementAuditService],
})
export class PayrollSettlementAuditModule {}
