import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { LearnerService } from './learner.service';
import { LearningRouteMediaService } from './learning-route-media.service';
import { LearningRoutesController } from './learning-routes.controller';
import { LearningRoutesService } from './learning-routes.service';

@Module({
  imports: [ResponseModule, S3Module],
  controllers: [LearningRoutesController],
  providers: [LearningRoutesService, LearnerService, LearningRouteMediaService],
  exports: [LearnerService, LearningRouteMediaService],
})
export class LearningRoutesModule {}
