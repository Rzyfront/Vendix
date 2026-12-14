import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { DocumentLinesImportTarget } from './document-lines.import-target';

/**
 * Registers the document lines target of the universal importer (u3-16,
 * §5.3 «Entrega sin escritura»). There is no writer: the lines go to the
 * assistant of POP or Remisiones, which creates the document (D4).
 *
 * Provider of `ImportsModule` (§16.3: the parent adds this registrar, the
 * `ImportDocumentLinesController` and the `ImportDocumentLinesService`, and
 * removes `document_lines` from `IMPORT_DEFERRED_KINDS`; then
 * `prisma-singleton:audit`). No other module is imported: check-lines runs
 * as its pure function (`matchBulkPurchaseLines`) over the store's client.
 */
@Injectable()
export class DocumentLinesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new DocumentLinesImportTarget(this.prisma));
  }
}
