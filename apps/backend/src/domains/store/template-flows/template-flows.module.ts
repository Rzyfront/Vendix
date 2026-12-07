import { Module, OnModuleInit } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { EmailModule } from '../../../email/email.module';
import { ResponseService } from '@common/responses/response.service';
import { S3Module } from '../../../common/services/s3.module';
import { TemplateAssignmentsService } from './template-assignments.service';
import { TemplateAssignmentsController } from './template-assignments.controller';
import { TemplateDispatchService } from './template-dispatch.service';
import { TemplateTokenResolver } from './template-token-resolver.service';
import { EmailTemplateSender } from './email-template.sender';
import { EmailAssetUrlService } from './email-asset-url.service';
import { EmailAssetsController } from './email-assets.controller';
import { TemplateFlowTriggersListener } from './triggers/template-flow-triggers.listener';

/**
 * QUI-1131 · Templates in business flows (CONTRATO-PLANTILLAS-FLUJOS.md):
 * assignments, token resolver, dispatcher and the email sender. QUI-1132
 * registers `WhatsappTemplateSender` with `TemplateDispatchService.registerSender`.
 */
@Module({
  imports: [PrismaModule, EmailModule, S3Module],
  controllers: [TemplateAssignmentsController, EmailAssetsController],
  providers: [
    TemplateAssignmentsService,
    TemplateDispatchService,
    TemplateTokenResolver,
    EmailTemplateSender,
    EmailAssetUrlService,
    TemplateFlowTriggersListener,
    ResponseService,
  ],
  exports: [
    TemplateAssignmentsService,
    TemplateDispatchService,
    TemplateTokenResolver,
    EmailTemplateSender,
    EmailAssetUrlService,
  ],
})
export class TemplateFlowsModule implements OnModuleInit {
  constructor(
    private readonly dispatch: TemplateDispatchService,
    private readonly emailSender: EmailTemplateSender,
  ) {}

  onModuleInit(): void {
    this.dispatch.registerSender(this.emailSender);
  }
}
