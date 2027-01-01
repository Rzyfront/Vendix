import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ResponseModule } from '@common/responses/response.module';
import { S3Module } from '@common/services/s3.module';
import { AiIngestModule } from '../../../common/ai-ingest/ai-ingest.module';
import { DecisionsChoiceClient } from '../../../ai-engine/decisions/decisions-choice.client';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { PaymentReceiptUploadController } from './controllers/payment-receipt-upload.controller';
import { PaymentReceiptUploadService } from './services/payment-receipt-upload.service';
import { PaymentRequestsModule } from '../payment-requests/payment-requests.module';
import { EncryptionService } from '../../../common/services/encryption.service';
import { PAYMENT_NOTICE_RECEIVER } from './inbound/payment-notice.types';
import { PaymentNoticeReceiverService } from './inbound/payment-notice-receiver.service';
import { EmailSignatureVerifierService } from './inbound/email-signature-verifier.service';
import { PaymentMatchingService } from './services/payment-matching.service';
import { PaymentValidationActionsService } from './services/payment-validation-actions.service';
import { PaymentCenterQueryService } from './services/payment-center-query.service';
import { OrderPaymentSealService } from './services/order-payment-seal.service';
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
import { PaymentBankGuideController } from './controllers/payment-bank-guide.controller';
import { PaymentBankGuideService } from './services/payment-bank-guide.service';
import {
  PAYMENT_AI_QUEUE,
  PAYMENT_CLASSIFIER,
  PAYMENT_NOTICE_EXTRACTOR,
  PAYMENT_RECEIPT_VISION,
} from './payment-validation.types';
import { ReceiptVisionAdapter } from './ai/adapters/receipt-vision.adapter';
import { PaymentClassifierAdapter } from './ai/adapters/payment-classifier.adapter';
import { NoticeExtractorAdapter } from './ai/adapters/notice-extractor.adapter';
import { PaymentAiOrchestratorService } from './ai/payment-ai-orchestrator.service';
import { PaymentAiProcessor } from './ai/payment-ai.processor';
import { PaymentAiSweeperJob } from './ai/payment-ai-sweeper.job';
import { PaymentAiQueueService } from './ai/payment-ai-queue.service';
import { PaymentAiQueryService } from './ai/payment-ai-query.service';
import { PaymentAiController } from './ai/payment-ai.controller';
import { PaymentReceiptReuseService } from './ai/payment-receipt-reuse.service';
import { PaymentAutoValidationService } from './auto/payment-auto-validation.service';
import { PaymentAutoValidationJob } from './auto/payment-auto-validation.job';
import { AutoValidatedTicketListener } from './auto/auto-validated-ticket.listener';
import { PaymentNoticeSourcesController } from './controllers/payment-notice-sources.controller';
import { PaymentNoticeSourcesService } from './sources/payment-notice-sources.service';
import { PaymentNoticeHoldsService } from './sources/payment-notice-holds.service';
import { PaymentNoticeHoldsJob } from './sources/payment-notice-holds.job';
import { PaymentReceiptSourceService } from './ai/payment-receipt-source.service';
import { PaymentDisclaimerController } from './disclaimer/payment-disclaimer.controller';
import { PaymentDisclaimerService } from './disclaimer/payment-disclaimer.service';
import { ReceiptReadService } from './ai/receipt-read.service';
import { BlockedAttemptRecorder } from './blocked/blocked-attempt.recorder';
import { PaymentCheckController } from './check/payment-check.controller';
import { PaymentCheckFollowUpProcessor } from './check/payment-check-follow-up.processor';
import { PAYMENT_CHECK_QUEUE, PaymentCheckFollowUpQueue } from './check/payment-check-follow-up.queue';
import { PaymentCheckService } from './check/payment-check.service';
import { UnseenTransfersJob } from './alerts/unseen-transfers.job';
import { ValidatedOrderFinishJob } from './auto-finish/order-auto-finish.job';
import { OrderAutoFinishListener } from './auto-finish/order-auto-finish.listener';
import { OrderAutoFinishService } from './auto-finish/order-auto-finish.service';
import { PaymentInsightsModule } from './insights/payment-insights.module';

/**
 * QUI-1197 — módulo Pagos + asistente de validación de pagos.
 * Plan: odd/tasks/qui-1197-pagos-validacion.md.
 *
 * - Recepción: el consumidor SES/SQS de documentos recibidos rutea las
 *   direcciones `pagos-<hex32>@…` a `PAYMENT_NOTICE_RECEIVER` (mismo patrón
 *   que `flujos-`), resuelto con `ModuleRef` sin acoplar los módulos.
 * - QUI-1197 F4 (IA opcional, odd/tasks/qui-1197-pagos-ia.md): cola
 *   `payment-ai-analysis`, barrido `@Cron`, orquestador y adaptadores de IA
 *   detrás de puertos. `AiPoolService` llega por `SubscriptionsModule`
 *   (`@Global`), sin importarlo: así no hay ciclo de módulos. Con el
 *   interruptor apagado nada de esto escribe ni llama.
 * - Validar reutiliza `OrderFlowService.confirmPayment` y
 *   `PaymentRequestsService.confirm/reject` (no se duplican efectos).
 */
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    S3Module,
    OrderFlowModule,
    PaymentRequestsModule,
    AiIngestModule,
    NotificationsModule,
    OrderHistoryModule,
    // El root BullMQ (Redis) es @Global vía QueueModule: aquí solo la cola local.
    BullModule.registerQueue({ name: PAYMENT_AI_QUEUE }),
    BullModule.registerQueue({ name: PAYMENT_CHECK_QUEUE }),
    PaymentInsightsModule,
  ],
  controllers: [
    PaymentCenterController,
    PaymentCenterActionsController,
    PaymentCenterRevertController,
    PaymentCenterLookupController,
    PaymentAssistantTestController,
    PaymentBankGuideController,
    PaymentAiController,
    PaymentReceiptUploadController,
    PaymentDisclaimerController,
    PaymentNoticeSourcesController,
    PaymentCheckController,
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
    PaymentBankGuideService,
    PaymentCenterQueryService,
    OrderPaymentSealService,
    PaymentNoticesQueryService,
    PaymentNoticeRawService,
    PaymentAssistantSettingsService,
    PaymentReceiptUploadService,
    // QUI-1197 F4: IA opcional.
    DecisionsChoiceClient,
    ReceiptVisionAdapter,
    PaymentClassifierAdapter,
    NoticeExtractorAdapter,
    { provide: PAYMENT_RECEIPT_VISION, useExisting: ReceiptVisionAdapter },
    { provide: PAYMENT_CLASSIFIER, useExisting: PaymentClassifierAdapter },
    { provide: PAYMENT_NOTICE_EXTRACTOR, useExisting: NoticeExtractorAdapter },
    PaymentReceiptSourceService,
    PaymentReceiptReuseService,
    PaymentAiQueueService,
    PaymentAiOrchestratorService,
    PaymentAiQueryService,
    PaymentAiProcessor,
    PaymentAiSweeperJob,
    // QUI-1449: validación automática (en pruebas, apagada por defecto).
    PaymentAutoValidationService,
    PaymentAutoValidationJob,
    AutoValidatedTicketListener,
    PaymentDisclaimerService,
    // QUI-1488: transferencias que no aparecen en el banco.
    UnseenTransfersJob,
    // QUI-1489: finalizar la orden sola cuando se valide su pago.
    OrderAutoFinishService,
    OrderAutoFinishListener,
    ValidatedOrderFinishJob,
    // QUI-1467: varios correos, cada uno con sus cuentas.
    PaymentNoticeSourcesService,
    PaymentNoticeHoldsService,
    PaymentNoticeHoldsJob,
    // QUI-1462: «¿entró este pago?» desde Vex y WhatsApp.
    ReceiptReadService,
    BlockedAttemptRecorder,
    PaymentCheckFollowUpQueue,
    PaymentCheckFollowUpProcessor,
    PaymentCheckService,
  ],
  exports: [
    PAYMENT_NOTICE_RECEIVER,
    PaymentValidationActionsService,
    PaymentReceiptUploadService,
    PaymentCheckService,
  ],
})
export class PaymentValidationModule {}
