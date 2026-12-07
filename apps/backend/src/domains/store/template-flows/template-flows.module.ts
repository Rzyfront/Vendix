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
import { WhatsappTemplateSender } from './whatsapp-template.sender';
import { TemplateFlowTriggersListener } from './triggers/template-flow-triggers.listener';
import { TemplateFlowBookingListener } from './triggers/template-flow-booking.listener';

/**
 * Templates in business flows (CONTRATO-PLANTILLAS-FLUJOS.md): assignments,
 * token resolver, dispatcher and the channel senders. QUI-1132 registers
 * `WhatsappTemplateSender`; QUI-1131 registers `EmailTemplateSender`.
 */
@Module({
  imports: [PrismaModule, EmailModule, S3Module, MessagingModule],
  controllers: [TemplateAssignmentsController],
  providers: [
    TemplateAssignmentsService,
    TemplateDispatchService,
    TemplateTokenResolver,
    WhatsappTemplateSender,
    TemplateFlowTriggersListener,
    TemplateFlowBookingListener,
    ResponseService,
  ],
  exports: [
    TemplateAssignmentsService,
    TemplateDispatchService,
    TemplateTokenResolver,
    WhatsappTemplateSender,
  ],
})
export class TemplateFlowsModule implements OnModuleInit {
  constructor(
    private readonly dispatch: TemplateDispatchService,
    private readonly whatsappSender: WhatsappTemplateSender,
  ) {}

  onModuleInit(): void {
    this.dispatch.registerSender(this.whatsappSender);
  }
}
