import { Injectable, OnModuleInit } from '@nestjs/common';
import { AiScanHandlerRegistry } from '@common/ai-scan-jobs/ai-scan-handler.registry';
import { DianHabilitationScannerService } from './dian-config/dian-habilitation-scanner.service';
import { ResolutionScannerService } from './resolutions/resolution-scanner.service';
import { InvoiceDraftScannerService } from './invoice-draft-scan/invoice-draft-scanner.service';
import { SupportDocumentScannerService } from './support-document-scan/support-document-scanner.service';

/**
 * Registra UNA sola vez los handlers `dian_habilitation`, `dian_resolution`,
 * `invoice_draft` y `support_document_draft` de la cola `ai-scan`. Los scanners se proveen también en otros módulos
 * (org, superadmin); este registrar se declara solo en `InvoicingModule`.
 */
@Injectable()
export class FiscalScanHandlersRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: AiScanHandlerRegistry,
    private readonly habilitationScanner: DianHabilitationScannerService,
    private readonly resolutionScanner: ResolutionScannerService,
    private readonly invoiceDraftScanner: InvoiceDraftScannerService,
    private readonly supportDocumentScanner: SupportDocumentScannerService,
  ) {}

  onModuleInit(): void {
    this.registry.register('dian_habilitation', ({ files, reportProgress }) =>
      this.habilitationScanner.scanHabilitationFromFiles(files, { reportProgress }),
    );
    this.registry.register('dian_resolution', ({ files, reportProgress }) =>
      this.resolutionScanner.scanResolutionFromFiles(files, { reportProgress }),
    );
    // Borrador de factura de venta: la nota libre viaja en `params.note` y el
    // contexto (`store` por defecto | `platform` para el riel super-admin) en
    // `params.context`. El contexto del job (quién encoló) valida el riel.
    this.registry.register('invoice_draft', ({ files, params, context, reportProgress }) =>
      this.invoiceDraftScanner.scanDraftFromFiles(files, {
        note: typeof params?.note === 'string' ? params.note : null,
        context: params?.context === 'platform' ? 'platform' : 'store',
        job_context: context ?? null,
        reportProgress,
      }),
    );
    // QUI-1548: el texto pegado viaja en `params.text`.
    this.registry.register(
      'support_document_draft',
      ({ files, params, context, reportProgress }) =>
        this.supportDocumentScanner.scan(files, {
          text: typeof params?.text === 'string' ? params.text : null,
          context: params?.context === 'platform' ? 'platform' : 'store',
          job_context: context ?? null,
          reportProgress,
        }),
    );
  }
}
