import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { ApiPartnerOffboardingController } from './offboarding.controller';
import { ApiPartnerOffboardingService } from './offboarding.service';

/**
 * «Dar de baja» a comercio (ODD vendix-factura-api, C6). `SubscriptionStateService`
 * comes from the @Global `SubscriptionsModule`.
 */
@Module({
  imports: [PrismaModule, ResponseModule, S3Module],
  controllers: [ApiPartnerOffboardingController],
  providers: [ApiPartnerOffboardingService],
})
export class ApiPartnerOffboardingModule {}
