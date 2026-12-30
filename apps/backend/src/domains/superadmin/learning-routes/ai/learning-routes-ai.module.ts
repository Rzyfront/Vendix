import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { AiIngestModule } from '../../../../common/ai-ingest/ai-ingest.module';
import { LearningRoutesModule } from '../../../video-library/learning-routes/learning-routes.module';
import { LearningRoutesAdminModule } from '../learning-routes-admin.module';
import { LearningRouteDesignerService } from './learning-route-designer.service';
import { LearningRouteMediaJobsService } from './learning-route-media-jobs.service';
import { LearningRoutesAiController } from './learning-routes-ai.controller';
import { LearningRoutesAiProcessor } from './learning-routes-ai.processor';
import { LEARNING_ROUTES_AI_QUEUE } from './learning-routes-ai.queue';

/** QUI-1503 — Vex propone rutas y crea sus voces e imágenes. `AIEngineModule` es global. */
@Module({
  imports: [
    BullModule.registerQueue({ name: LEARNING_ROUTES_AI_QUEUE }),
    ResponseModule,
    S3Module,
    AiIngestModule,
    LearningRoutesModule,
    LearningRoutesAdminModule,
  ],
  controllers: [LearningRoutesAiController],
  providers: [
    LearningRouteDesignerService,
    LearningRouteMediaJobsService,
    LearningRoutesAiProcessor,
  ],
})
export class LearningRoutesAiModule {}
