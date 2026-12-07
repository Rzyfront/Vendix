import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { PlatformOrgService } from '../../../common/services/platform-org.service';
import { SubscriptionsModule } from '../../store/subscriptions/subscriptions.module';
import { FiscalOnboardingController } from './fiscal-onboarding.controller';
import { FiscalOnboardingService } from './fiscal-onboarding.service';

/** QUI-1082 — `GET /superadmin/fiscal-onboarding`. */
@Module({
  imports: [PrismaModule, ResponseModule, SubscriptionsModule],
  controllers: [FiscalOnboardingController],
  providers: [FiscalOnboardingService, PlatformOrgService],
})
export class SuperadminFiscalOnboardingModule {}
