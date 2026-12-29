import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { LearningRoutesModule } from '../../video-library/learning-routes/learning-routes.module';
import { LearningRoutesAdminController } from './learning-routes-admin.controller';
import { LearningRoutesAdminService } from './learning-routes-admin.service';

@Module({
  imports: [ResponseModule, S3Module, LearningRoutesModule],
  controllers: [LearningRoutesAdminController],
  providers: [LearningRoutesAdminService],
  exports: [LearningRoutesAdminService],
})
export class LearningRoutesAdminModule {}
