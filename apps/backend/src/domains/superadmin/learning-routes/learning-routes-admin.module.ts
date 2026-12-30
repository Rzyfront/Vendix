import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { LearningRoutesModule } from '../../video-library/learning-routes/learning-routes.module';
import { NotificationsModule } from '../../store/notifications/notifications.module';
import { LearningCommunityAdminController } from './community/learning-community-admin.controller';
import { LearningCommunityAdminService } from './community/learning-community-admin.service';
import { LearningRoutesAdminController } from './learning-routes-admin.controller';
import { LearningRoutesAdminService } from './learning-routes-admin.service';

@Module({
  imports: [ResponseModule, S3Module, LearningRoutesModule, NotificationsModule],
  // La comunidad primero: sus direcciones fijas chocan con `:id`.
  controllers: [LearningCommunityAdminController, LearningRoutesAdminController],
  providers: [LearningRoutesAdminService, LearningCommunityAdminService],
  exports: [LearningRoutesAdminService],
})
export class LearningRoutesAdminModule {}
