import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ProductsBulkImportHandler } from '../../bulk-import/handlers/products-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { ProductsBulkService } from '../../products/products-bulk.service';
import { ProductsService } from '../../products/products.service';
import { ProductVariantService } from '../../products/services/product-variant.service';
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
  private readonly logger = new Logger(ProductsImportTargetsRegistrar.name);

  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly handler: ProductsBulkImportHandler,
    private readonly writer: ProductsBulkService,
    private readonly mapper: BulkColumnMapperService,
    private readonly products: ProductsService,
    private readonly variants: ProductVariantService,
    private readonly events: EventEmitter2,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new ProductsImportTargetAdapter(
        this.handler,
        this.prisma,
        this.writer,
        this.mapper,
        {
          variants: this.variants,
          assertProductVatAssignmentAllowed: (taxes) => this.products.assertProductVatAssignmentAllowed(taxes),
          applyProductNature: (values, product) => this.products.applyProductNature(values, product),
          announceChanges: (store, product_ids) => {
            try {
              // One event per page, as a bulk edit does.
              this.events.emit('products.bulk_updated', { ...store, product_ids });
            } catch (error) {
              this.logger.warn(`products.bulk_updated not emitted: ${(error as Error)?.message}`);
            }
          },
        },
      ),
    );
  }
}
