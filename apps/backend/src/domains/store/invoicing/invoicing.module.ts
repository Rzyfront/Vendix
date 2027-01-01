import { PlanEmissionGateService } from '../subscriptions/services/plan-emission-gate.service';
import { AiIngestModule } from '../../../common/ai-ingest/ai-ingest.module';
import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createInvoicingTools } from '../../../ai-engine/tools/domains/invoicing.tools';
import { ResponseModule } from '../../../common/responses/response.module';
import { S3Module } from '../../../common/services/s3.module';
import { S3Service } from '../../../common/services/s3.service';
import { QrService } from '@common/services/qr.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { InvoiceProviderModule } from './providers/invoice-provider.module';
import { DianDirectModule } from './providers/dian-direct/dian-direct.module';
import { InvoicingController } from './invoicing.controller';
import { ResolutionsController } from './resolutions/resolutions.controller';
import { DianConfigController } from './dian-config/dian-config.controller';
import { SuperAdminCertificatesPendingController } from './dian-config/dian-config.controller';
import { InvoicingService } from './invoicing.service';
import { InvoiceFlowService } from './invoice-flow/invoice-flow.service';
import { CreditNotesService } from './credit-notes/credit-notes.service';
import { CreditNoteBalanceService } from './credit-notes/credit-note-balance.service';
import { InvoiceEmissionGateService } from './services/invoice-emission-gate.service';
import { StoreFiscalEstablishmentController } from './establishments/fiscal-establishment.controller';
import { FiscalEstablishmentsService } from './establishments/fiscal-establishments.service';
import { ResolutionsService } from './resolutions/resolutions.service';
import { ResolutionScannerService } from './resolutions/resolution-scanner.service';
import { DianHabilitationScannerService } from './dian-config/dian-habilitation-scanner.service';
import { FiscalScanHandlersRegistrar } from './fiscal-scan-handlers.registrar';
import { InvoiceDraftScannerService } from './invoice-draft-scan/invoice-draft-scanner.service';
import { InvoiceDraftScanController } from './invoice-draft-scan/invoice-draft-scan.controller';
import { SupportDocumentScannerService } from './support-document-scan/support-document-scanner.service';
import { SupportDocumentScanController } from './support-document-scan/support-document-scan.controller';
import { PlatformOrgService } from '../../../common/services/platform-org.service';
import { SettingsModule } from '../settings/settings.module';
import { InvoiceNumberGenerator } from './utils/invoice-number-generator';
import { InvoiceCalculatorService } from './services/invoice-calculator.service';
import { TrmService } from './services/trm.service';
import { CustomerFiscalIdentityValidator } from './validators/customer-fiscal-identity.validator';
import { FiscalDocumentValidator } from './validators/fiscal-document.validator';
import { DianConfigService } from './dian-config/dian-config.service';
import { BullModule } from '@nestjs/bullmq';
import { DianTestSetProcessor } from './dian-config/dian-test-set.processor';
import { DianTestService } from './dian-config/dian-test.service';
import { DianNumberingRangeService } from './dian-config/dian-numbering-range.service';
import { InvoicePdfService } from './services/invoice-pdf.service';
import { DianEventsService } from './services/dian-events.service';
import { InvoiceRetryQueueService } from './services/invoice-retry-queue.service';
import { InvoiceRetryListener } from './services/invoice-retry.listener';
import { FiscalTransmissionLedgerService } from './services/fiscal-transmission-ledger.service';
import { ManualCertificateIssuerAdapter } from './dian-config/certificates/manual-certificate-issuer.adapter';
import { ModuleFlowGuard } from '../../../common/guards/module-flow.guard';
import { WithholdingTaxModule } from '../withholding-tax/withholding-tax.module';
import { CustomersModule } from '../customers/customers.module';
import { PosFiscalController } from './pos/pos-fiscal.controller';
import { PosFiscalEmissionService } from './pos/pos-fiscal-emission.service';
import { OneShotEmissionService } from './one-shot-emission.service';
import { OrdersBulkInvoicingController } from './bulk/orders-bulk-invoicing.controller';
import { OrdersBulkInvoicingService } from './bulk/orders-bulk-invoicing.service';
import { OrderLeaseModule } from '../../../common/locks/order-lease.module';
import { ManualInvoiceEmissionService } from './manual-invoice-emission.service';
import { PurchaseOrderSupportDocumentService } from './purchase-order-support/purchase-order-support-document.service';
import { SupportDocumentsService } from './support-documents/support-documents.service';
import { PosSaleCompletedListener } from './pos/pos-sale-completed.listener';
import { ProfilesController } from './profiles/profiles.controller';
import { ProfilesModule } from './profiles/profiles.module';
import { InvoiceDeliveryModule } from './delivery/invoice-delivery.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { AccountsReceivableModule } from '../accounts-receivable/accounts-receivable.module';
import { ReceivedDocumentsModule as SharedReceivedDocumentsModule } from '../../received-documents/received-documents.module';
import { StoreDocumentEmailReceptionController } from '../../received-documents/store-document-email-reception.controller';
import { StoreReceivedDocumentsController } from '../../received-documents/store-received-documents.controller';
import { StoreDocumentReceptionConnectionsController } from '../../received-documents/store-document-reception-connections.controller';

@Module({
  imports: [
    AiIngestModule,
    ResponseModule,
    PrismaModule,
    S3Module,
    OrderHistoryModule,
    // Cartera de la orden facturada a crédito (`OneShotEmissionService`). Sin
    // ciclo: AccountsReceivableModule solo importa Prisma/Response/AP.
    AccountsReceivableModule,
    InvoiceProviderModule,
    DianDirectModule,
    WithholdingTaxModule,
    // Alta del cliente capturado en línea en la factura (`createInlineCustomer`)
    // delega en `CustomersService`. Sin ciclo: `CustomersModule` sólo importa
    // Response/Metadata/Email.
    CustomersModule,
    // Escáner IA de borrador de factura: moneda de la tienda + decimales
    // (`SettingsService.getStoreCurrencyInfo`). Sin ciclo: SettingsModule no
    // importa InvoicingModule.
    SettingsModule,
    // Cola del set de pruebas DIAN. Se registra en CADA módulo que declara
    // `DianTestService` en sus providers, porque Nest instancia el servicio una
    // vez por módulo y cada instancia necesita resolver su `@InjectQueue`.
    BullModule.registerQueue({ name: 'dian-test-set' }),
    // Proveedores de los perfiles de facturación. Su CONTROLLER va en el array
    // de abajo, no acá: ver la nota de `profiles.module.ts`.
    ProfilesModule,
    SharedReceivedDocumentsModule,
    // E.6 — reenvío de facturas a otro correo. A diferencia de `ProfilesModule`,
    // SÍ declara su propio controller (ver `invoice-delivery.controller.ts`):
    // su ruta de 4 segmentos no colisiona con el `:id` de `InvoicingController`.
    InvoiceDeliveryModule,
    // Lease por orden en Redis (`emitOrder` y la facturación masiva).
    OrderLeaseModule,
  ],
  controllers: [
    DianConfigController,
    // QUI-657 — cola de plataforma para tramitar certificados de firma de los
    // tenants que no tienen uno. Vive en este módulo (no en super-admin) porque
    // reutiliza `DianConfigService` y el adaptador de validación de certificados
    // sin reexportarlos; su prefijo de ruta y su permiso sí son de plataforma.
    SuperAdminCertificatesPendingController,
    ResolutionsController,
    // ANTES de `InvoicingController`, igual que resolutions y dian-config, y por
    // el mismo motivo verificado: `InvoicingController` monta en `store/invoicing`
    // con `@Get(':id')`, así que registrado primero atrapa
    // `GET /api/store/invoicing/profiles` y `ParseIntPipe` responde 400 sobre la
    // cadena «profiles». Express resuelve por orden de registro y el orden es la
    // posición en ESTE array. No lo muevas debajo.
    ProfilesController,
    // Mismo motivo: `store/invoicing/establishment` antes de `@Get(':id')`.
    StoreFiscalEstablishmentController,
    // Keep the more-specific received-document prefix ahead of InvoicingController
    // (`GET :id`), which otherwise captures `received-documents` as an invoice id.
    // The nested `connections` collection must precede the parent
    // `received-documents/:id` route for the same Express registration-order reason.
    StoreDocumentReceptionConnectionsController,
    StoreDocumentEmailReceptionController,
    StoreReceivedDocumentsController,
    // `store/invoicing/scan-draft/async` ANTES de `InvoicingController`, que
    // monta `@Post(':id/...')` sobre el mismo prefijo.
    InvoiceDraftScanController,
    // QUI-1548: `store/invoicing/scan-support-document/async`, mismo motivo.
    SupportDocumentScanController,
    // `store/orders/bulk/invoice`: prefijo propio, sin choque con `InvoicingController`.
    OrdersBulkInvoicingController,
    InvoicingController,
    // Superficie fiscal del POS. Controller aparte a propósito: no lleva
    // `@RequireModuleFlow('invoicing')`, porque el indicador del cajero tiene
    // que poder preguntar el estado incluso en una tienda que no factura
    // electrónicamente — y responder «no aplica» en vez de 403.
    PosFiscalController,
  ],
  providers: [
    // Renders the DIAN verification URL as a scannable PNG for the invoice's
    // graphic representation. Registered as a direct provider, matching how
    // `products.module.ts` consumes it — there is no `QrModule` in this repo.
    QrService,
    // Las dos compuertas de emisión (área fiscal activa + habilitación DIAN
    // viva) extraídas de `InvoicingService`, para que el carril de notas de
    // crédito cruce el MISMO predicado y no una copia. Va antes que sus dos
    // consumidores por legibilidad; el orden no importa para Nest.
    InvoiceEmissionGateService,
    InvoicingService,
    InvoiceFlowService,
    CreditNotesService,
    CreditNoteBalanceService,
    ResolutionsService,
    FiscalEstablishmentsService,
    ResolutionScannerService,
    DianHabilitationScannerService,
    InvoiceDraftScannerService,
    // QUI-1548: lee la cuenta de cobro o cotización; en la plataforma usa el
    // plan de cuentas de Vendix (`PlatformOrgService`, sin estado de tienda).
    SupportDocumentScannerService,
    PlatformOrgService,
    FiscalScanHandlersRegistrar,
    InvoiceNumberGenerator,
    // Motor aritmético único del documento, puerta de identidad fiscal del
    // adquiriente y prevalidador DIAN del documento. Los tres son PUROS —sin
    // Prisma, sin contexto, sin HTTP— y se registran como providers sólo para
    // poder inyectarlos; se pueden instanciar con `new` en un test sin levantar
    // Nest.
    InvoiceCalculatorService,
    CustomerFiscalIdentityValidator,
    FiscalDocumentValidator,
    // TRM oficial (Superintendencia Financiera vía datos abiertos). Singleton de
    // módulo A PROPÓSITO: su caché es de instancia, y una TRM publicada es
    // inmutable, así que una sola instancia sirve a todas las tiendas sin
    // riesgo de mezclar datos de tenants —la TRM no es un dato de tenant—.
    TrmService,
    DianConfigService,
    DianTestService,
    // Cruce entre los rangos que la DIAN tiene autorizados (`GetNumberingRange`)
    // y las `invoice_resolutions` guardadas. Depende de `DianTestService` sólo
    // para la llamada SOAP —credenciales WS-Security incluidas—: aquí vive el
    // parseo, el diff y la escritura, y sobre todo la regla de que la ClTec se
    // compara en el servidor y nunca sale al cliente.
    DianNumberingRangeService,
    // Worker de la cola `dian-test-set`. Se registra SOLO aquí: las otras dos
    // superficies (organización y plataforma) reusan este mismo servicio, y un
    // worker por módulo levantaría tres consumidores para la misma cola.
    DianTestSetProcessor,
    InvoicePdfService,
    DianEventsService,
    InvoiceRetryQueueService,
    InvoiceRetryListener,
    FiscalTransmissionLedgerService,
    ManualCertificateIssuerAdapter,
    ModuleFlowGuard,
    // Carril del POS: emisión desacoplada del cobro + el oyente que la dispara
    // después del commit de la venta.
    PosFiscalEmissionService,
    OneShotEmissionService,
    OrdersBulkInvoicingService,
    // Creación manual + emisión opcional (`emit_immediately`) reusando
    // `InvoiceFlowService.validate` + `send`.
    ManualInvoiceEmissionService,
    // QUI-684 — documento soporte generado desde la orden de compra.
    PurchaseOrderSupportDocumentService,
    SupportDocumentsService,
    PosSaleCompletedListener,
  ],
  exports: [
    InvoicingService,
    InvoiceFlowService,
    CreditNotesService,
    CreditNoteBalanceService,
    InvoicePdfService,
    DianEventsService,
    InvoiceRetryQueueService,
    FiscalTransmissionLedgerService,
    PosFiscalEmissionService,
    // QUI-1451: el panel de la organización lee los establecimientos.
    FiscalEstablishmentsService,
    // Exported so `DianTestSetRepollJob` can re-poll DIAN for a pending
    // habilitación batch without a second copy of the WS-Security credential
    // loading and the persistence rules.
    DianTestService,
    // Escáner IA de borrador: el riel super-admin
    // (`superadmin/subscriptions/fiscal/sales-invoices/scan-draft/async`) llama
    // `assertReady()` antes de encolar el mismo kind `invoice_draft`.
    InvoiceDraftScannerService,
    // QUI-1548: lo mismo para el documento soporte de la plataforma.
    SupportDocumentScannerService,
    // `/api/v1/invoices` (Vendix Factura API) emits a just-created invoice with
    // the same validate + send steps as the panel's «emitir de una vez».
    ManualInvoiceEmissionService,
  ],
})
export class InvoicingModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly invoicingService: InvoicingService,
    private readonly invoiceFlowService: InvoiceFlowService,
    private readonly dianEventsService: DianEventsService,
    private readonly resolutionsService: ResolutionsService,
    private readonly dianConfigService: DianConfigService,
    private readonly certificateAdapter: ManualCertificateIssuerAdapter,
    private readonly s3Service: S3Service,
    // FV0 · TV0.5: plan lock in the N3 previews (@Global SubscriptionsModule).
    @Optional() private readonly planEmissionGate?: PlanEmissionGateService,
    // QUI-1548: crear documentos soporte en borrador desde Vex.
    @Optional() private readonly supportDocuments?: SupportDocumentsService,
  ) {}

  /**
   * Registra la familia invoicing (F-28..F-38) para el agente. Vive aquí y no
   * en `AIEngineModule` porque ese módulo es `@Global()`: importar un dominio
   * por familia genera ciclos de dependencia. `AIToolRegistry` se exporta
   * global, así que la dependencia apunta del dominio al motor y este módulo
   * no importa nada extra (`ManualCertificateIssuerAdapter` es provider
   * propio y `S3Service` llega por el `S3Module` ya importado).
   */
  onModuleInit(): void {
    this.toolRegistry.registerMany(
      createInvoicingTools({
        invoicingService: this.invoicingService,
        invoiceFlowService: this.invoiceFlowService,
        dianEventsService: this.dianEventsService,
        resolutionsService: this.resolutionsService,
        dianConfigService: this.dianConfigService,
        certificateAdapter: this.certificateAdapter,
        s3Service: this.s3Service,
        planEmissionGate: this.planEmissionGate,
        supportDocuments: this.supportDocuments,
      }),
    );
  }
}
