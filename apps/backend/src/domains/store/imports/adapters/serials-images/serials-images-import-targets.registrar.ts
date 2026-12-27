import { Injectable, OnModuleInit } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { ProductsBulkImageService } from '../../../products/products-bulk-image.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ProductImagesZipImportTarget } from './product-images-zip.import-target';
import { SerialNumbersImportTarget } from './serial-numbers.import-target';

/**
 * Registers the serial numbers and product images (ZIP by SKU) targets of the
 * universal importer (u3-17). Both call today's writers unchanged:
 * `InventorySerialNumbersService.bulkBackfill` and
 * `ProductsBulkImageService.processImageZip`.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit, imports `InventorySerialNumbersModule` and
 * `ProductsModule` — which already export both services — and removes
 * `serial_numbers` and `product_images_zip` from `IMPORT_DEFERRED_KINDS`;
 * then `prisma-singleton:audit`).
 */
@Injectable()
export class SerialsImagesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly serials: InventorySerialNumbersService,
    private readonly images: ProductsBulkImageService,
    private readonly s3: S3Service,
  ) {}

  onModuleInit(): void {
    this.registry.register(new SerialNumbersImportTarget(this.prisma, this.serials));
    this.registry.register(new ProductImagesZipImportTarget(this.prisma, this.images, this.s3));
  }
}
