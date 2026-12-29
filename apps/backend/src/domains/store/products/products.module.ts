import { Module, OnModuleInit } from '@nestjs/common';
import { BulkUploadsModule } from '../bulk-uploads/bulk-uploads.module';
import { BulkUploadHandlerRegistry } from '../bulk-uploads/bulk-upload-handler.registry';
import { ProductsBulkJobHandler } from './products-bulk-job.handler';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createProductTools } from '../../../ai-engine/tools/domains/products.tools';
import { createVariantTools } from '../../../ai-engine/tools/domains/variants.tools';
import { createPricingTools } from '../../../ai-engine/tools/domains/pricing.tools';
import { createProductWriteTools } from '../../../ai-engine/tools/domains/writes.tools';
import { createProductTaxTools } from '../../../ai-engine/tools/domains/product-taxes.tools';
import { createSetPricesTools } from '../../../ai-engine/tools/domains/set-prices.tools';
import { SettingsService } from '../settings/settings.service';
import { OfficialFiscalQueryService } from '../official-fiscal/official-fiscal-query.service';
import { StoreOfficialFiscalModule } from '../official-fiscal/official-fiscal.module';
import { ProductTaxExcelService } from './tax-review/product-tax-excel.service';
import { ProductTaxReviewService } from './tax-review/product-tax-review.service';
import { ProductTaxesController } from './tax-review/product-taxes.controller';
import { ProductsService } from './products.service';
import { ProductsController } from './products.controller';
import { ProductsBulkController } from './products-bulk.controller';
import { ProductsBulkService } from './products-bulk.service';
import { ProductsBulkImageController } from './products-bulk-image.controller';
import { ProductsBulkImageService } from './products-bulk-image.service';
import { BulkImageSessionService } from './bulk-image-session.service';
import { ProductsBulkEditController } from './products-bulk-edit.controller';
import { ProductsBulkEditService } from './products-bulk-edit.service';
import { ProductVariantService } from './services/product-variant.service';
import { PriceResolverService } from './services/price-resolver.service';
import { ResponseModule } from '@common/responses/response.module';
import { InventoryModule } from '../inventory/inventory.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { S3Module } from '@common/services/s3.module';
import { AccessValidationService } from '@common/services/access-validation.service';
import { QrService } from '@common/services/qr.service';
import { PromotionsModule } from '../promotions/promotions.module';
import { PriceTiersModule } from '../price-tiers/price-tiers.module';
import { PriceTiersService } from '../price-tiers/price-tiers.service';
import { SettingsModule } from '../settings/settings.module';
// `AutoEntryService.validateProductAccountCodes()` — la subcuenta PUC escrita a
// mano sobre un producto/variante se valida contra el `chart_of_accounts` de la
// organización ANTES de persistirla. Sin esto, un código con forma válida pero
// inexistente se guardaba y la factura acreditaba en silencio la cuenta por
// defecto.
//
// La arista es SEGURA en las dos direcciones: `AccountingModule` sólo importa
// Response/Prisma/S3/AccountsPayable/Bull, ninguno de los cuales llega a
// `ProductsModule`; y el archivo `auto-entry.service.ts` no alcanza —ni
// transitivamente— ningún archivo de `products/`, así que tampoco hay ciclo de
// import a nivel de módulo compilado (swc iza los `export *`).
import { AiScanHandlerRegistry } from '@common/ai-scan-jobs';
import { AccountingModule } from '../accounting/accounting.module';
// QUI-432: los productos de un combo se guardan como receta base.
// `RecipesModule` solo importa Response/Prisma/S3: sin ciclo.
import { RecipesModule } from '../recipes/recipes.module';

@Module({
  imports: [
    ResponseModule,
    BulkUploadsModule,
    InventoryModule,
    PrismaModule,
    S3Module,
    PromotionsModule,
    // O-12/O-13 — `PriceTiersService` para `createPricingTools`. Sin ciclo:
    // `PriceTiersModule` solo importa Response/Prisma.
    PriceTiersModule,
    // F4 — SettingsService.getFiscalData() para el gate "no responsable de IVA".
    SettingsModule,
    // Exporta `AutoEntryService`: valida la subcuenta PUC del producto/variante.
    AccountingModule,
    RecipesModule,
    // QUI-1209 — tabla oficial de impuestos (QUI-1208), solo lectura.
    StoreOfficialFiscalModule,
  ],
  controllers: [
    ProductsController,
    ProductsBulkController,
    ProductsBulkImageController,
    // QUI-567. Va después de ProductsController: sus rutas POST de 2 segmentos
    // (`/bulk-edit`, `/bulk-edit/preview`) no colisionan con los `@Post(':id/...')`
    // de aquel, y el `@Get(':id')` no aplica porque bulk-edit sólo expone POST.
    ProductsBulkEditController,
    ProductTaxesController,
  ],
  providers: [
    ProductsService,
    ProductsBulkService,
    ProductsBulkJobHandler,
    ProductsBulkImageService,
    BulkImageSessionService,
    ProductsBulkEditService,
    ProductVariantService,
    PriceResolverService,
    AccessValidationService,
    QrService,
    ProductTaxReviewService,
    ProductTaxExcelService,
  ],
  exports: [
    ProductsService,
    ProductsBulkService,
    ProductsBulkImageService,
    ProductsBulkEditService,
    ProductVariantService,
    PriceResolverService,
  ],
})
export class ProductsModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly productsService: ProductsService,
    private readonly priceResolver: PriceResolverService,
    private readonly settingsService: SettingsService,
    private readonly priceTiersService: PriceTiersService,
    private readonly productsBulkEditService: ProductsBulkEditService,
    private readonly aiScanRegistry: AiScanHandlerRegistry,
    private readonly bulkJobRegistry: BulkUploadHandlerRegistry,
    private readonly productsBulkJobHandler: ProductsBulkJobHandler,
    private readonly taxReview: ProductTaxReviewService,
    private readonly officialFiscal: OfficialFiscalQueryService,
  ) {}

  /**
   * Registers the products tool family for the AI agent. It lives here and not
   * in `AIEngineModule` because that module is `@Global()`: importing one
   * domain module per tool family into it generates dependency cycles.
   * `AIToolRegistry` is exported globally, so the dependency points from the
   * domain to the engine and this module imports nothing extra.
   */
  onModuleInit(): void {
    // QUI-1009: carga masiva durable de productos.
    this.bulkJobRegistry.register(this.productsBulkJobHandler);

    // Cola genérica `ai-scan`: mejora/generación de imagen de producto. El
    // resultado se sube a S3 y el job devuelve key + URL firmada (sin base64).
    for (const kind of [
      'product_image_enhance',
      'product_image_generate',
    ] as const) {
      this.aiScanRegistry.register(kind, ({ params, context, jobId }) =>
        this.productsService.runImageScanJob(kind, params, context, jobId),
      );
    }

    this.toolRegistry.registerMany(
      createProductTools({
        productsService: this.productsService,
        priceResolver: this.priceResolver,
        settingsService: this.settingsService,
      }),
    );

    // O-9..O-11 — `create/update/delete_variant`. Delegan en
    // `ProductsService`, que ya es propiedad de este módulo.
    this.toolRegistry.registerMany(
      createVariantTools({
        productsService: this.productsService,
      }),
    );

    // O-12/O-13 — `manage_price_tiers` + `set_product_tier_override`, y
    // T1/T2 — `preview_/manage_product_price_tiers` (bulk-edit de tarifas).
    // Delegan en `PriceTiersService` (dueño, importado vía
    // `PriceTiersModule`) y `ProductsService` (contexto producto/variantes
    // para la exclusión multi-tarifa ⊕ variantes).
    this.toolRegistry.registerMany(
      createPricingTools({
        priceTiersService: this.priceTiersService,
        productsService: this.productsService,
        productsBulkEditService: this.productsBulkEditService,
      }),
    );

    // `update_product_price` y `create_product`. Ambas delegan en
    // `ProductsService`, que ya es propiedad de este módulo: registrarlas desde
    // aquí no cuesta ningún import cruzado entre dominios.
    this.toolRegistry.registerMany(
      createProductWriteTools({
        productsService: this.productsService,
      }),
    );

    // QUI-1209 — revisar, asignar y deshacer impuestos con la tabla oficial.
    this.toolRegistry.registerMany(
      createProductTaxTools({
        taxReview: this.taxReview,
        officialFiscal: this.officialFiscal,
      }),
    );

    // `set_prices`: precios de una lista o categoría en una sola aprobación.
    this.toolRegistry.registerMany(
      createSetPricesTools({ productsService: this.productsService }),
    );
  }
}
