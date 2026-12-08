import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
import { PaymentRequestsModule } from '../payment-requests/payment-requests.module';
import { EncryptionService } from '../../../common/services/encryption.service';
import {
  DisabledPaymentAssistantAi,
  PAYMENT_ASSISTANT_AI,
} from './payment-validation.types';
import { PAYMENT_NOTICE_RECEIVER } from './inbound/payment-notice.types';
import { PaymentNoticeReceiverService } from './inbound/payment-notice-receiver.service';
import { EmailSignatureVerifierService } from './inbound/email-signature-verifier.service';
import { PaymentMatchingService } from './services/payment-matching.service';
import { PaymentValidationActionsService } from './services/payment-validation-actions.service';
import { PaymentCenterQueryService } from './services/payment-center-query.service';
import { PaymentNoticesQueryService } from './services/payment-notices-query.service';
import { PaymentNoticeRawService } from './services/payment-notice-raw.service';
import { PaymentAssistantSettingsService } from './services/payment-assistant-settings.service';
import { PaymentCenterController } from './controllers/payment-center.controller';
import { PaymentCenterActionsController } from './controllers/payment-center-actions.controller';
import { PaymentCenterRevertController } from './controllers/payment-center-revert.controller';
import { PaymentValidationRevertService } from './services/payment-validation-revert.service';
import { PaymentCenterLookupController } from './controllers/payment-center-lookup.controller';
import { PaymentCenterLookupService } from './services/payment-center-lookup.service';
import { PaymentAssistantTestController } from './controllers/payment-assistant-test.controller';
import { PaymentAssistantTestService } from './services/payment-assistant-test.service';

/**
 * QUI-1197 — módulo Pagos + asistente de validación de pagos.
 * Plan: odd/tasks/qui-1197-pagos-validacion.md.
 *
 * - Recepción: el consumidor SES/SQS de documentos recibidos rutea las
 *   direcciones `pagos-<hex32>@…` a `PAYMENT_NOTICE_RECEIVER` (mismo patrón
 *   que `flujos-`), resuelto con `ModuleRef` sin acoplar los módulos.
 * - Validar reutiliza `OrderFlowService.confirmPayment` y
 *   `PaymentRequestsService.confirm/reject` (no se duplican efectos).
 */
@Module({
  imports: [PrismaModule, ResponseModule, S3Module, OrderFlowModule, PaymentRequestsModule],
  controllers: [
    PaymentCenterController,
    PaymentCenterActionsController,
    PaymentCenterRevertController,
    PaymentCenterLookupController,
    PaymentAssistantTestController,
  ],
  providers: [
    EncryptionService,
    EmailSignatureVerifierService,
    PaymentNoticeReceiverService,
    { provide: PAYMENT_NOTICE_RECEIVER, useExisting: PaymentNoticeReceiverService },
    PaymentMatchingService,
    PaymentValidationActionsService,
    PaymentValidationRevertService,
    PaymentCenterLookupService,
    PaymentAssistantTestService,
    PaymentCenterQueryService,
    PaymentNoticesQueryService,
    PaymentNoticeRawService,
    PaymentAssistantSettingsService,
    { provide: PAYMENT_ASSISTANT_AI, useClass: DisabledPaymentAssistantAi },
  ],
  exports: [PAYMENT_NOTICE_RECEIVER, PaymentValidationActionsService],
})
export class PaymentValidationModule {}
