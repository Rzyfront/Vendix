import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ReceivedDocumentsXmlImportTarget } from './received-documents-xml.import-target';

/**
 * Registers the derivation of UBL XML (u3-18, §5.3.3).
 *
 * Provider of `ImportsModule` (§16.3: the parent adds this registrar,
 * `ImportReceivedXmlService` and `ImportReceivedXmlController`, imports
 * `ReceivedDocumentsModule` and removes `received_documents_xml` from
 * `IMPORT_DEFERRED_KINDS`; then `prisma-singleton:audit`).
 */
@Injectable()
export class ReceivedXmlImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new ReceivedDocumentsXmlImportTarget(this.prisma));
  }
}
