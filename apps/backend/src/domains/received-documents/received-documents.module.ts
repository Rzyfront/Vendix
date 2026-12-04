import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';

import { PrismaModule } from '../../prisma/prisma.module';
import { ResponseModule } from '../../common/responses/response.module';
import { S3Module } from '../../common/services/s3.module';
import { FiscalContextResolverService } from '../fiscal-operations/services/fiscal-context-resolver.service';
import { ReceivedDocumentsService } from './received-documents.service';
import { ReceivedDocumentParserService } from './services/received-document-parser.service';
import { ReceivedDocumentStorageService } from './services/received-document-storage.service';
import { ReceivedDocumentsContextService } from './services/received-documents-context.service';
import { ReceivedDocumentPagesService } from './services/received-document-pages.service';
import { ReceivedDocumentScanService } from './services/received-document-scan.service';
import { ReceivedDocumentScanQueueService } from './services/received-document-scan-queue.service';
import { ReceivedDocumentScanProcessor } from './services/received-document-scan.processor';
import { ReceivedDocumentMatchCandidatesService } from './services/received-document-match-candidates.service';
import { ReceivedDocumentMatchAllocationsService } from './services/received-document-match-allocations.service';
import { ReceivedDocumentMatchExpensesService } from './services/received-document-match-expenses.service';
import { DocumentReceptionConnectionsService } from './services/document-reception-connections.service';
import { DocumentReceptionHttpService } from './services/document-reception-http.service';
import { DocumentReceptionEnvelopeService } from './services/document-reception-envelope.service';
import { DocumentReceptionIngestService } from './services/document-reception-ingest.service';
import { DocumentReceptionSyncLeaseService } from './services/document-reception-sync-lease.service';
import { DocumentReceptionWebhookService } from './services/document-reception-webhook.service';
import { DocumentReceptionSyncService } from './services/document-reception-sync.service';
import { DocumentReceptionSyncQueueService } from './services/document-reception-sync-queue.service';
import { DocumentReceptionSyncProcessor } from './services/document-reception-sync.processor';
import { DocumentReceptionSyncSchedulerService } from './services/document-reception-sync-scheduler.service';
import { DocumentReceptionManualSyncService } from './services/document-reception-manual-sync.service';
import { DocumentReceptionRunResolutionService } from './services/document-reception-run-resolution.service';
import { PublicDocumentReceptionWebhookController } from './public-document-reception-webhook.controller';
import { StoreReceivedDocumentAccountingController } from './store-received-document-accounting.controller';
import { OrganizationReceivedDocumentAccountingController } from './organization-received-document-accounting.controller';
import { ReceivedDocumentAccountingEvidenceService } from './services/received-document-accounting-evidence.service';
import { ReceivedBuyerEventEnablementService } from './services/received-buyer-event-enablement.service';
import { SuperAdminReceivedBuyerEventsController } from './super-admin-received-buyer-events.controller';
import { OrganizationDocumentEmailReceptionController } from './organization-document-email-reception.controller';
import { DianDirectModule } from '../store/invoicing/providers/dian-direct/dian-direct.module';
import { OrgStoreOperationsGate } from '../organization/accounting/org-store-operations.gate';
import { ReceivedBuyerEventReservationService } from './services/received-buyer-event-reservation.service';
import { ReceivedBuyerEventPayloadService } from './services/received-buyer-event-payload.service';
import { ReceivedBuyerEventDispatchService } from './services/received-buyer-event-dispatch.service';
import { DocumentEmailInboxService } from './services/document-email-inbox.service';
import { DocumentEmailGmailCodeService } from './services/document-email-gmail-code.service';
import { DocumentEmailHistoryService } from './services/document-email-history.service';
import { DocumentEmailMimeService } from './services/document-email-mime.service';
import { DocumentEmailZipService } from './services/document-email-zip.service';
import { DocumentEmailAttachmentService } from './services/document-email-attachment.service';
import { DocumentEmailSqsConsumerService } from './services/document-email-sqs-consumer.service';
import { DOCUMENT_EMAIL_PROCESSOR } from './interfaces/document-email-reception.interface';
import { ReceivedDocumentInboxStatusService } from './services/received-document-inbox-status.service';

/** Shared reception pipeline; this module also owns narrow read-only evidence routes. */
@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    S3Module,
    DianDirectModule,
    BullModule.registerQueue({ name: 'received-document-scan' }),
    BullModule.registerQueue({ name: 'document-reception-sync' }),
  ],
  controllers: [PublicDocumentReceptionWebhookController, StoreReceivedDocumentAccountingController, OrganizationReceivedDocumentAccountingController, OrganizationDocumentEmailReceptionController, SuperAdminReceivedBuyerEventsController],
  providers: [
    OrgStoreOperationsGate,
    DocumentEmailInboxService,
    DocumentEmailGmailCodeService,
    DocumentEmailHistoryService,
    DocumentEmailMimeService,
    DocumentEmailZipService,
    DocumentEmailAttachmentService,
    DocumentEmailSqsConsumerService,
    { provide: DOCUMENT_EMAIL_PROCESSOR, useExisting: DocumentEmailAttachmentService },
    FiscalContextResolverService,
    ReceivedDocumentsContextService,
    ReceivedDocumentAccountingEvidenceService,
    ReceivedBuyerEventEnablementService,
    ReceivedBuyerEventReservationService,
    ReceivedBuyerEventPayloadService,
    ReceivedBuyerEventDispatchService,
    ReceivedDocumentsService,
    ReceivedDocumentInboxStatusService,
    ReceivedDocumentParserService,
    ReceivedDocumentStorageService,
    ReceivedDocumentPagesService,
    ReceivedDocumentScanService,
    ReceivedDocumentScanQueueService,
    ReceivedDocumentScanProcessor,
    ReceivedDocumentMatchCandidatesService,
    ReceivedDocumentMatchAllocationsService,
    ReceivedDocumentMatchExpensesService,
    DocumentReceptionHttpService,
    DocumentReceptionConnectionsService,
    DocumentReceptionEnvelopeService,
    DocumentReceptionIngestService,
    DocumentReceptionSyncLeaseService,
    DocumentReceptionWebhookService,
    DocumentReceptionSyncService,
    DocumentReceptionSyncQueueService,
    DocumentReceptionSyncProcessor,
    DocumentReceptionSyncSchedulerService,
    DocumentReceptionManualSyncService,
    DocumentReceptionRunResolutionService,
  ],
  exports: [
    DocumentEmailInboxService,
    DocumentEmailGmailCodeService,
    DocumentEmailHistoryService,
    ReceivedDocumentsContextService,
    ReceivedDocumentAccountingEvidenceService,
    ReceivedBuyerEventEnablementService,
    ReceivedBuyerEventDispatchService,
    ReceivedDocumentsService,
    ReceivedDocumentScanQueueService,
    ReceivedDocumentMatchCandidatesService,
    ReceivedDocumentMatchAllocationsService,
    ReceivedDocumentMatchExpensesService,
    DocumentReceptionConnectionsService,
    DocumentReceptionManualSyncService,
    DocumentReceptionRunResolutionService,
  ],
})
export class ReceivedDocumentsModule {}
