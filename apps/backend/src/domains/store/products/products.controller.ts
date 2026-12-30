import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  Res,
  StreamableFile,
  UseGuards,
  ParseIntPipe,
  HttpStatus,
  HttpCode,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { ProductsService } from './products.service';
import { ProductVariantService } from './services/product-variant.service';
import {
  CreateProductDto,
  UpdateProductDto,
  ComboItemDto,
  CreateProductVariantDto,
  UpdateProductVariantDto,
  ProductImageDto,
  SetVariantImageDto,
  ProductQueryDto,
  GenerateProductDescriptionDto,
  GenerateProductImageEnhancementDto,
  GenerateProductImageDto,
  UpdateProductPromotionsDto,
  LogSearchSelectionDto,
} from './dto';
import { ComboComponentsService } from '../recipes/combo-components.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { Req } from '@nestjs/common';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { AiScanJobService } from '@common/ai-scan-jobs';

/** Tope del data URI de `image_url` que viaja por Redis en el job async (~5 MB). */
const MAX_ASYNC_IMAGE_DATA_URI_LENGTH = 5 * 1024 * 1024;

@Controller('store/products')
@UseGuards(PermissionsGuard)
export class ProductsController {
  constructor(
    private readonly productsService: ProductsService,
    private readonly productVariantService: ProductVariantService,
    private readonly responseService: ResponseService,
    private readonly aiScanJobService: AiScanJobService,
    private readonly comboComponents: ComboComponentsService,
  ) {}

  /**
   * QUI-432: validates the combo components BEFORE the product is persisted,
   * so a bad list (repeated product, missing component, variants…) rejects
   * the whole save instead of leaving a half-saved combo behind. A request
   * that also adds variants is rejected too: a combo with variants is armed
   * per variant from Recetas.
   */
  private async assertComboItems(
    isComboRequested: boolean | undefined,
    items: ComboItemDto[] | undefined,
    variants: unknown[] | undefined,
    productId?: number,
  ): Promise<void> {
    if (!items || isComboRequested === false) return;
    if (variants?.length) {
      throw new VendixHttpException(
        ErrorCodes.RECIPE_VARIANT_REQUIRED,
        'Este producto tiene variantes: arma los productos incluidos de cada variante desde Recetas.',
      );
    }
    await this.comboComponents.assertComponentsValid(items, productId);
  }

  /**
   * QUI-432: after the product is saved, its combo components (when sent and
   * the product is a combo) replace the items of its base recipe. Returned
   * with the product so the form shows exactly what was stored.
   */
  private async applyComboItems(
    product: any,
    isComboRequested: boolean | undefined,
    items: ComboItemDto[] | undefined,
  ) {
    const isCombo = product?.is_combo ?? isComboRequested;
    if (!items || !product?.id || isCombo !== true) return product;
    const combo_items = await this.comboComponents.syncComponents(
      product.id,
      items,
    );
    return { ...product, combo_items };
  }
  @ApiOperation({
    summary:
      'Redactar con IA la descripción comercial de un producto a partir de su nombre y sus datos',
  })
  @Post('generate-description')
  @Permissions('store:products:create')
  async generateDescription(@Body() dto: GenerateProductDescriptionDto) {
    try {
      const result = await this.productsService.generateDescription(dto);
      return this.responseService.success(
        result,
        'Descripción generada exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al generar la descripción',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Mejorar con IA la foto de un producto',
  })
  @Post('enhance-image')
  @Permissions('store:products:create', 'store:products:update')
  /** @deprecated Usar `POST store/products/enhance-image/async`. */
  async enhanceImage(@Body() dto: GenerateProductImageEnhancementDto) {
    const result = await this.productsService.enhanceImage(dto);
    return this.responseService.success(result, 'Imagen mejorada exitosamente');
  }

  @ApiOperation({
    summary:
      'Generar con IA una imagen de producto a partir de descripción y contexto',
  })
  @Post('generate-image')
  @Permissions('store:products:create', 'store:products:update')
  /** @deprecated Usar `POST store/products/generate-image/async`. */
  async generateImage(@Body() dto: GenerateProductImageDto) {
    const result = await this.productsService.generateImage(dto);
    return this.responseService.success(result, 'Imagen generada exitosamente');
  }

  @ApiOperation({
    summary:
      'Descargar los bytes de una imagen de producto generada con IA (proxy autenticado; el bucket no tiene CORS)',
  })
  @Get('ai-image')
  @Permissions('store:products:create', 'store:products:update')
  async getAiImage(
    @Query('key') key: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const buffer = await this.productsService.getAiImageBytes(key);
    response.setHeader('Content-Type', 'image/png');
    response.setHeader('Cache-Control', 'private, max-age=3600');
    return new StreamableFile(buffer);
  }

  @ApiOperation({
    summary: 'Encolar la mejora con IA de la foto de un producto (async, 202 + job_id)',
  })
  @Post('enhance-image/async')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('store:products:create', 'store:products:update')
  async enhanceImageAsync(@Body() dto: GenerateProductImageEnhancementDto) {
    if (
      typeof dto.image_url === 'string' &&
      dto.image_url.length > MAX_ASYNC_IMAGE_DATA_URI_LENGTH
    ) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'La imagen supera el tamaño máximo permitido (5 MB)',
      );
    }
    const { job_id } = await this.aiScanJobService.enqueue(
      'product_image_enhance',
      [],
      { ...dto },
    );
    return this.responseService.success({ job_id }, 'Generación encolada');
  }

  @ApiOperation({
    summary: 'Encolar la generación con IA de una imagen de producto (async, 202 + job_id)',
  })
  @Post('generate-image/async')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('store:products:create', 'store:products:update')
  async generateImageAsync(@Body() dto: GenerateProductImageDto) {
    const { job_id } = await this.aiScanJobService.enqueue(
      'product_image_generate',
      [],
      { ...dto },
    );
    return this.responseService.success({ job_id }, 'Generación encolada');
  }

  @ApiOperation({
    summary:
      'Registrar una selección del buscador (telemetría CTR-por-posición, E.4)',
  })
  @Post('search-selections')
  @Permissions('store:products:read')
  async logSearchSelection(@Body() dto: LogSearchSelectionDto) {
    const result = await this.productsService.logSearchSelection(dto);
    return this.responseService.created(result, 'Selección registrada');
  }

  @ApiOperation({
    summary:
      'Crear un producto: nombre, precios, costo, impuestos, categorías, marca, unidades de medida, stock inicial y variantes',
  })
  @Post()
  @Permissions('store:products:create')
  async create(
    @Body() createProductDto: CreateProductDto,
    @Req() req: AuthenticatedRequest,
  ) {
    try {
      const { combo_items, ...productDto } = createProductDto;
      await this.assertComboItems(
        productDto.is_combo,
        combo_items,
        productDto.variants,
      );
      const result = await this.applyComboItems(
        await this.productsService.create(productDto as CreateProductDto),
        productDto.is_combo,
        combo_items,
      );
      return this.responseService.created(
        result,
        'Producto creado exitosamente',
      );
    } catch (error) {
      // IVA cycle (F4): deja propagar las excepciones tipadas Vendix (p.ej.
      // FISCAL_VAT_NOT_RESPONSIBLE_001) al AllExceptionsFilter para conservar
      // el status 412 + error_code + details; el resto usa el legacy.
      if (error instanceof VendixHttpException) throw error;
      return this.responseService.error(
        error.message || 'Error al crear el producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Listar los productos de la tienda con búsqueda, filtros y paginación',
  })
  @Get()
  @Permissions('store:products:read')
  async findAll(
    @Query() query: ProductQueryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    try {
      const result = await this.productsService.findAll(query);
      if (result.data && result.meta) {
        // B.2 (ADR-08): `meta.search` solo viaja con `search`. El spread
        // condicional preserva la llamada de 5 args cuando no hay search
        // (contrato que fijan los specs existentes; B.3 los extiende).
        return this.responseService.paginated(
          result.data,
          result.meta.total,
          result.meta.page,
          result.meta.limit,
          'Productos obtenidos exitosamente',
          ...(result.meta.search ? [result.meta.search] : []),
        );
      }
      return this.responseService.success(
        result,
        'Productos obtenidos exitosamente',
      );
    } catch (error) {
      // B.1 (F-003, patrón `create()`): deja propagar las excepciones tipadas
      // Vendix al AllExceptionsFilter para conservar status + error_code +
      // details; sin esto, todo throw nuevo (tokenizer, rank, hydrate) caía
      // a 200 `success:false` sin código: grilla vacía silenciosa.
      if (error instanceof VendixHttpException) throw error;
      return this.responseService.error(
        error.message || 'Error al obtener los productos',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Ver qué promociones tiene aplicadas un producto',
  })
  @Get(':id/promotions')
  @Permissions('store:products:read')
  async getProductPromotions(@Param('id', ParseIntPipe) id: number) {
    try {
      const result = await this.productsService.getProductPromotions(id);
      return this.responseService.success(
        result,
        'Promociones del producto obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener las promociones del producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Cambiar a qué promociones pertenece un producto',
  })
  @Patch(':id/promotions')
  @Permissions('store:products:update')
  async updateProductPromotions(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProductPromotionsDto,
  ) {
    try {
      const result = await this.productsService.updateProductPromotions(
        id,
        dto.promotion_ids,
      );
      return this.responseService.success(
        result,
        'Promociones del producto actualizadas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al actualizar las promociones del producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  /**
   * GET /api/store/products/ids
   *
   * Materializa sólo los ids que satisfacen los mismos filtros del listado,
   * para habilitar "seleccionar todos los resultados del filtro" en la edición
   * masiva (QUI-567) sin traer productos completos.
   *
   * `total` es el conteo real sin tope y `capped` avisa cuando el conjunto real
   * excede `MAX_PRODUCT_IDS`, para que la UI lo diga en voz alta en lugar de
   * truncar en silencio.
   *
   * IMPORTANTE: debe declararse ANTES de `@Get(':id')` — Nest resuelve por
   * orden de declaración y `:id` capturaría `ids` como parámetro, haciendo
   * fallar el `ParseIntPipe` con un 400.
   */
  @ApiOperation({
    summary:
      'Listar solo los identificadores de los productos que cumplen un filtro, para operaciones masivas',
  })
  @Get('ids')
  @Permissions('store:products:read')
  async findIds(@Query() query: ProductQueryDto) {
    try {
      const result = await this.productsService.findIds(query);
      return this.responseService.success(
        result,
        'IDs de productos obtenidos exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener los IDs de productos',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  /**
   * GET /api/store/products/barcode-duplicates — QUI-1118.
   *
   * Consulta de solo lectura: códigos de barras que la tienda usa en más de
   * un producto, variante o presentación (de productos no archivados). Son
   * los códigos que el escáner del POS no puede resolver sin ambigüedad; la
   * limpieza la decide la tienda. Debe declararse ANTES de `@Get(':id')`.
   */
  @ApiOperation({
    summary:
      'Listar los códigos de barras repetidos en varios productos, variantes o presentaciones de la tienda',
  })
  @Get('barcode-duplicates')
  @Permissions('store:products:read')
  async findDuplicateBarcodes() {
    const result = await this.productsService.findDuplicateBarcodes();
    return this.responseService.success(
      result,
      'Códigos de barras repetidos obtenidos exitosamente',
    );
  }

  @ApiOperation({
    summary:
      'Ver el detalle completo de un producto: precios, impuestos, stock, variantes, imágenes y presentaciones de venta',
  })
  @Get(':id')
  @Permissions('store:products:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    try {
      const product = await this.productsService.findOne(id);
      // QUI-432: the combo form reopens with the products it includes.
      const result =
        product?.is_combo === true
          ? {
              ...product,
              combo_items: await this.comboComponents.getComponents(id),
            }
          : product;
      return this.responseService.success(
        result,
        'Producto obtenido exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener el producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Listar los productos de una tienda concreta',
  })
  @Get('store/:storeId')
  @Permissions('store:products:read')
  async findByStore(@Param('storeId', ParseIntPipe) storeId: number) {
    try {
      const result = await this.productsService.getProductsByStore(storeId);
      return this.responseService.success(
        result,
        'Productos de la tienda obtenidos exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener los productos de la tienda',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Buscar un producto por su slug dentro de una tienda',
  })
  @Get('slug/:slug/store/:storeId')
  @Permissions('store:products:read')
  async findBySlug(
    @Param('slug') slug: string,
    @Param('storeId', ParseIntPipe) storeId: number,
  ) {
    try {
      const result = await this.productsService.findBySlug(storeId, slug);
      return this.responseService.success(
        result,
        'Producto obtenido exitosamente por slug',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener el producto por slug',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Editar un producto: nombre, descripción, precio, costo, margen, impuestos, categorías, marca, unidades de medida, presentaciones de venta habilitadas, stock por ubicación y variantes',
  })
  @Patch(':id')
  @Permissions('store:products:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() updateProductDto: UpdateProductDto,
  ) {
    try {
      const { combo_items, ...productDto } = updateProductDto;
      await this.assertComboItems(
        productDto.is_combo,
        combo_items,
        productDto.variants,
        id,
      );
      const result = await this.applyComboItems(
        await this.productsService.update(id, productDto as UpdateProductDto),
        productDto.is_combo,
        combo_items,
      );
      return this.responseService.updated(
        result,
        'Producto actualizado exitosamente',
      );
    } catch (error) {
      // IVA cycle (F4): propaga la excepción tipada del gate al filtro.
      if (error instanceof VendixHttpException) throw error;
      return this.responseService.error(
        error.message || 'Error al actualizar el producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Generar el enlace de compra directa del producto en la tienda en línea',
  })
  @Post(':id/online-purchase-link')
  @Permissions('store:products:update')
  async generateOnlinePurchaseLink(@Param('id', ParseIntPipe) id: number) {
    try {
      const result = await this.productsService.generateOnlinePurchaseLink(id);
      return this.responseService.success(
        result,
        'Link y QR de compra online generados exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al generar el link y QR de compra online',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Desactivar un producto para que deje de venderse, sin borrarlo',
  })
  @Patch(':id/deactivate')
  @Permissions('store:products:delete')
  async deactivate(@Param('id', ParseIntPipe) id: number) {
    try {
      await this.productsService.deactivate(id);
      return this.responseService.success(
        null,
        'Producto desactivado exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al desactivar el producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  /**
   * CP-PURCHASE-TRANSPARENCY D.4 / D.9 — vista previa del castigo de
   * inventario que precede al archivado. ESTRICTAMENTE DE SOLO LECTURA.
   *
   * Permiso `admin_delete` y no `read`: es el ensayo de una operación
   * irreversible, y enumera existencias y su valoración. Quien no puede
   * archivar no necesita saber cuánto se destruiría.
   */
  @ApiOperation({
    summary:
      'Ver qué existencias se darán de baja si se archiva el producto (no escribe nada)',
  })
  @Get(':id/archive-preview')
  @Permissions('store:products:admin_delete')
  async previewArchive(@Param('id', ParseIntPipe) id: number) {
    const plan = await this.productsService.previewArchiveWriteOff(id);
    return this.responseService.success(
      plan,
      'Vista previa del archivado calculada',
    );
  }

  /**
   * SIN try/catch, y es el arreglo (FB-09).
   *
   * `responseService.error()` RETORNA el sobre en vez de lanzarlo, así que el
   * `catch` que había aquí convertía CUALQUIER rechazo en un HTTP 200 con
   * `success:false` enterrado en el cuerpo. Con D.4 eso pasa de feo a
   * peligroso: un archivado rechazado por reservas activas, por existencias
   * fuera de alcance o por falta de confirmación se leería como éxito, y el
   * operador creería que borró el producto. El filtro global de excepciones ya
   * traduce `VendixHttpException` a su código y su estado.
   *
   * La confirmación viaja por query string porque `DELETE` no lleva cuerpo en
   * este contrato. El interceptor global de auditoría descarta el query string
   * (`audit.interceptor.ts:31`), pero eso da igual: `remove()` escribe su
   * propia fila con el token de confirmación dentro (D.8).
   */
  @ApiOperation({
    summary:
      'Archivar un producto definitivamente (da de baja sus existencias, previa confirmación)',
  })
  @Delete(':id')
  @Permissions('store:products:admin_delete')
  async remove(
    @Param('id', ParseIntPipe) id: number,
    @Query('confirm_stock_write_off') confirmStockWriteOff?: string,
  ) {
    await this.productsService.remove(id, {
      confirm_stock_write_off: confirmStockWriteOff === 'true',
    });
    return this.responseService.deleted('Producto eliminado exitosamente');
  }
  // Product Variants endpoints
  @ApiOperation({
    summary:
      'Agregar una variante al producto (talla, color, sabor) con su propio precio y stock',
  })
  @Post(':id/variants')
  @Permissions('store:products:create')
  async createVariant(
    @Param('id', ParseIntPipe) productId: number,
    @Body() createVariantDto: CreateProductVariantDto,
  ) {
    // SIN try/catch, por la misma razón que `removeVariant` abajo:
    // `responseService.error()` RETORNA el sobre en vez de lanzarlo, así que
    // atraparlo acá convertía un rechazo en HTTP 201. Verificado en ejecución:
    // el bloqueo por «este producto es insumo de una receta» respondía
    // `HTTP 201` con `statusCode: 422` enterrado en el cuerpo, y el frontend
    // —que mira el status— celebraba una variante que nunca se creó.
    const result = await this.productVariantService.createVariant(
      productId,
      createVariantDto,
    );
    return this.responseService.created(
      result,
      'Variante de producto creada exitosamente',
    );
  }

  /**
   * PATCH /api/store/products/variants/:variantId
   *
   * Actualiza una variante individual (SKU, precio, stock, atributos, etc).
   *
   * IMPORTANTE: este endpoint NO acepta cambios de imagen. Los campos
   * `image_id` y `variant_image_url` del DTO son ignorados silenciosamente
   * — la gestión de la imagen de variante la hace exclusivamente el
   * orquestador de producto completo (`PATCH /products/:id`). Ver el
   * JSDoc de `ProductVariantService.updateVariant` para más detalle.
   */
  @ApiOperation({
    summary:
      'Editar una variante del producto',
  })
  @Patch('variants/:variantId')
  @Permissions('store:products:update')
  async updateVariant(
    @Param('variantId', ParseIntPipe) variantId: number,
    @Body() updateVariantDto: UpdateProductVariantDto,
  ) {
    // SIN try/catch: mismo contrato de error que `createVariant`/`removeVariant`.
    // Acá importa especialmente porque este handler es el que rechaza con
    // INV_STOCK_001 cuando la variante tiene existencias en varias bodegas; con
    // el catch, ese rechazo salía como 200 y el editor de producto daba por
    // guardado un ajuste de stock que el backend había frenado.
    const result = await this.productVariantService.updateVariant(
      variantId,
      updateVariantDto,
    );
    return this.responseService.updated(
      result,
      'Variante de producto actualizada exitosamente',
    );
  }

  @ApiOperation({
    summary:
      'Eliminar una variante del producto',
  })
  @Delete('variants/:variantId')
  @Permissions('store:products:delete')
  async removeVariant(@Param('variantId', ParseIntPipe) variantId: number) {
    // SIN try/catch a propósito. `responseService.error()` RETORNA el sobre en
    // vez de lanzarlo, así que atrapar acá convertía el bloqueo por existencias
    // en un HTTP 200 con `success:false`: el frontend —que sólo mira el status—
    // mostraba "variante eliminada" mientras el backend la había protegido.
    // Verificado en runtime: la guarda respondía 200 con el mensaje de bloqueo.
    // La excepción sube al AllExceptionsFilter, que traduce
    // PROD_VARIANT_HAS_STOCK_001 a su 409 con el código tipado.
    const removed = await this.productVariantService.removeVariant(variantId);
    const message = 'Variante de producto eliminada exitosamente';
    // Quedan premios de fidelidad ganados con ella: la pantalla lo avisa.
    return removed?.loyalty_notice
      ? this.responseService.success({ loyalty_notice: removed.loyalty_notice }, message)
      : this.responseService.deleted(message);
  }

  // Product Images endpoints
  @ApiOperation({
    summary:
      'Agregar una imagen al producto',
  })
  @Post(':id/images')
  @Permissions('store:products:update')
  async addImage(
    @Param('id', ParseIntPipe) productId: number,
    @Body() imageDto: ProductImageDto,
  ) {
    try {
      const result = await this.productsService.addImage(productId, imageDto);
      return this.responseService.created(
        result,
        'Imagen de producto agregada exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al agregar la imagen del producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary: 'Poner la foto ya subida de una variante, sin tocar el resto del producto',
  })
  @Patch(':id/variants/:variantId/image')
  @Permissions('store:products:update')
  async setVariantImage(
    @Param('id', ParseIntPipe) productId: number,
    @Param('variantId', ParseIntPipe) variantId: number,
    @Body() dto: SetVariantImageDto,
  ) {
    const result = await this.productsService.setUploadedVariantImage(
      productId,
      variantId,
      dto.image_url,
    );
    return this.responseService.updated(result, 'Foto de la variante actualizada');
  }

  @ApiOperation({
    summary:
      'Quitar una imagen del producto',
  })
  @Delete('images/:imageId')
  @Permissions('store:products:update')
  async removeImage(@Param('imageId', ParseIntPipe) imageId: number) {
    try {
      await this.productsService.removeImage(imageId);
      return this.responseService.deleted(
        'Imagen de producto eliminada exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al eliminar la imagen del producto',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }

  @ApiOperation({
    summary:
      'Ver el resumen de productos de la tienda: totales, activos, sin stock y bajo mínimo',
  })
  @Get('stats/store/:storeId')
  @Permissions('store:products:read')
  async getProductStats(@Param('storeId', ParseIntPipe) storeId: number) {
    try {
      const result = await this.productsService.getProductStats(storeId);
      return this.responseService.success(
        result,
        'Estadísticas de productos obtenidas exitosamente',
      );
    } catch (error) {
      return this.responseService.error(
        error.message || 'Error al obtener las estadísticas de productos',
        error.response?.message || error.message,
        error.status || 400,
      );
    }
  }
}
