import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { AuditModule } from '../../../common/audit/audit.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AttendanceController } from './attendance.controller';
import { AttendanceEngine } from './attendance.engine';
import { AttendanceMarksService } from './attendance-marks.service';
import { AttendanceReportService } from './attendance-report.service';
import { AttendanceSettingsService } from './attendance-settings.service';

@Module({
  imports: [ResponseModule, PrismaModule, AuditModule],
  controllers: [AttendanceController],
  providers: [
    AttendanceEngine,
    AttendanceMarksService,
    AttendanceReportService,
    AttendanceSettingsService,
  ],
  exports: [AttendanceEngine],
})
export class AttendanceModule {}
