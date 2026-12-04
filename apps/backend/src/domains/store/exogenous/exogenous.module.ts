import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { ExogenousController } from './exogenous.controller';
import { ExogenousService } from './exogenous.service';
import { ExogenousGeneratorService } from './exogenous-generator.service';
import { ExogenousValidatorService } from './exogenous-validator.service';
import { ExogenousAuxiliaryService } from './exogenous-auxiliary.service';
import { ExogenousFileBuilderService } from './exogenous-file-builder.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { ExogenousConfigController } from './config/exogenous-config.controller';
import { ExogenousConfigService } from './config/exogenous-config.service';
import { ExogenousConfigScopeService } from './config/exogenous-config-scope.service';
import { ExogenousEngineService } from './engine/exogenous-engine.service';
import { ExogenousValidationService } from './engine/exogenous-validation.service';
import { ExogenousPreviewService } from './engine/exogenous-preview.service';
import { ExogenousPreviewController } from './engine/exogenous-preview.controller';

@Module({
  imports: [PrismaModule, ResponseModule, S3Module],
  controllers: [
    ExogenousController,
    ExogenousConfigController,
    ExogenousPreviewController,
  ],
  providers: [
    ExogenousService,
    ExogenousGeneratorService,
    ExogenousValidatorService,
    ExogenousFileBuilderService,
    ExogenousAuxiliaryService,
    FiscalScopeService,
    ExogenousConfigService,
    ExogenousConfigScopeService,
    ExogenousEngineService,
    ExogenousValidationService,
    ExogenousPreviewService,
  ],
  exports: [
    ExogenousService,
    ExogenousGeneratorService,
    ExogenousConfigService,
    ExogenousConfigScopeService,
    ExogenousPreviewService,
  ],
})
export class ExogenousModule {}
