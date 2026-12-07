import { Module, OnModuleInit } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { EmailModule } from '../../../email/email.module';
import { ResponseService } from '@common/responses/response.service';
import { S3Module } from '../../../common/services/s3.module';
import { MessagingModule } from '../../../messaging/messaging.module';
import { TemplateAssignmentsService } from './template-assignments.service';
import { TemplateAssignmentsController } from './template-assignments.controller';
import { TemplateDispatchService } from './template-dispatch.service';
import { TemplateTokenResolver } from './template-token-resolver.service';
import { EmailTemplateSender } from './email-template.sender';
import { WhatsappTemplateSender } from './whatsapp-template.sender';
import { EmailAssetUrlService } from './email-asset-url.service';
import { EmailAssetsController } from './email-assets.controller';
import { TemplateFlowTriggersListener } from './triggers/template-flow-triggers.listener';
import { TemplateFlowBookingListener } from './triggers/template-flow-booking.listener';

/**
 * QUI-1131 · Templates in business flows (CONTRATO-PLANTILLAS-FLUJOS.md):
 * assignments, token resolver, dispatcher and the channel senders: email
 * (QUI-1131) and `WhatsappTemplateSender` (QUI-1132), both registered with
 * `TemplateDispatchService.registerSender`.
 */
@Module({
  imports: [PrismaModule, EmailModule, S3Module, MessagingModule],
  controllers: [TemplateAssignmentsController, EmailAssetsController],
  providers: [
    TemplateAssignmentsService,
    TemplateDispatchService,
    TemplateTokenResolver,
    EmailTemplateSender,
    WhatsappTemplateSender,
    EmailAssetUrlService,
    TemplateFlowTriggersListener,
    TemplateFlowBookingListener,
    ResponseService,
  ],
  exports: [
    TemplateAssignmentsService,
    TemplateDispatchService,
    TemplateTokenResolver,
    EmailTemplateSender,
    WhatsappTemplateSender,
    EmailAssetUrlService,
  ],
})
export class TemplateFlowsModule implements OnModuleInit {
  constructor(
    private readonly dispatch: TemplateDispatchService,
    private readonly emailSender: EmailTemplateSender,
    private readonly whatsappSender: WhatsappTemplateSender,
  ) {}

  onModuleInit(): void {
    this.dispatch.registerSender(this.emailSender);
    this.dispatch.registerSender(this.whatsappSender);
  }
}
