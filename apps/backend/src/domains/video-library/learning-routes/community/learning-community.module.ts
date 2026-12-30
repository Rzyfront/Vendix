import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PlatformNotificationsModule } from '../../../superadmin/platform-notifications/platform-notifications.module';
import { LearningRoutesModule } from '../learning-routes.module';
import { LearningCommunityController } from './learning-community.controller';
import { LearningCommunityService } from './learning-community.service';

@Module({
  imports: [ResponseModule, LearningRoutesModule, PlatformNotificationsModule],
  controllers: [LearningCommunityController],
  providers: [LearningCommunityService],
})
export class LearningCommunityModule {}
