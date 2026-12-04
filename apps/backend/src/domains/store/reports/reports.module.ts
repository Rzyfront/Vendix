import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { ReportsController } from './reports.controller';
import { PayrollReportsExportService } from './payroll/payroll-reports-export.service';
import { PayrollReportsService } from './payroll/payroll-reports.service';

@Module({
  imports: [PrismaModule, ResponseModule],
  controllers: [ReportsController],
  providers: [PayrollReportsService, PayrollReportsExportService],
  // FV3 · TV3: Vex exports the same payroll reports (PayrollModule).
  exports: [PayrollReportsExportService],
})
export class ReportsModule {}
