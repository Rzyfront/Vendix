import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ProductsBulkImportHandler } from '../../bulk-import/handlers/products-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { ProductsBulkService } from '../../products/products-bulk.service';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ProductsImportTargetAdapter } from './products-import-target.adapter';

/**
 * Registers the products target of the universal importer (u3-03, §5.3.1).
 * It wraps the writer the legacy bulk path already uses
 * (`ProductsBulkService.uploadProducts`, C1) and validates with the legacy
 * handler's tree (`buildProductTree`).
 *
 * Provider of `BulkImportModule`, which owns the handler, the mapper and the
 * products writer (§16.3: the parent adds the line when it integrates the unit
 * and runs `prisma-singleton:audit`).
 */
@Injectable()
export class ProductsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly handler: ProductsBulkImportHandler,
    private readonly writer: ProductsBulkService,
    private readonly mapper: BulkColumnMapperService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new ProductsImportTargetAdapter(
        this.handler,
        this.prisma,
        this.writer,
        this.mapper,
      ),
    );
  }
}
