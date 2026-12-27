import { jobOrigin } from '../../../../common/queue/job-origin';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import {
  UseGuards,
  UseInterceptors,
  UploadedFile,
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  HttpCode,
  HttpStatus,
  BadRequestException,
  Logger,
  Optional,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { PurchaseOrdersService } from './purchase-orders.service';
import { InvoiceScannerService } from './invoice-scanner.service';
import { CreatePurchaseOrderDto } from './dto/create-purchase-order.dto';
import { UpdatePurchaseOrderDto } from './dto/update-purchase-order.dto';
import { PurchaseOrderQueryDto } from './dto/purchase-order-query.dto';
import { ReceivePurchaseOrderDto } from './dto/receive-purchase-order.dto';
import { ConfirmLineTaxesDto } from './dto/confirm-line-taxes.dto';
import { ReceivePurchaseOrderAsyncDto } from './dto/receive-purchase-order-async.dto';
import { PurchaseOrderReceiveQueueService } from './purchase-order-receive-queue.service';
import { RegisterPaymentDto } from './dto/register-payment.dto';
import { ConfigurePaymentPlanDto } from './dto/configure-payment-plan.dto';
import { AddAttachmentDto } from './dto/add-attachment.dto';
import { ConfirmScannedInvoiceDto } from './dto/scan-invoice.dto';
import { CostPreviewDto } from './dto/cost-preview.dto';
import { NewItemConflictsDto } from './dto/new-item-conflicts.dto';
import { ResolvePurchaseOrderLinesDto } from './dto/resolve-lines.dto';
import { CheckBulkPurchaseLinesDto } from './dto/check-bulk-lines.dto';
import {
  RevalidateInvoiceDto,
  REVALIDATE_CONSOLIDATED_MAX_BYTES,
} from './dto/revalidate-invoice.dto';
import {
  InvoiceRevalidateJob,
  InvoiceRevalidateJobStatusResult,
} from './interfaces/invoice-revalidate-job.interface';
import {
  InvoiceScanJob,
  InvoiceScanJobStatusResult,
} from './interfaces/invoice-scan-job.interface';
import { isSafeS3Key } from '@common/helpers/s3-url.helper';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import {
  AiJobMonitorService,
  AiJobStatusMeta,
} from '@common/ai-scan-jobs/ai-job-monitor.service';
import { LEGACY_AI_SOURCES } from '@common/ai-scan-jobs/ai-scan-sources';
import {
  PaymentReceiptScanJob,
  PaymentReceiptScanJobStatusResult,
} from './payment-receipt-scan-job.interface';

/** Mimites permitidos para el scan de comprobante (calque del patrón
 *  dispatch-notes: sharp solo procesa imagen; PDF → ver skill `vendix-ai-queue` v2.2). */
const PAYMENT_RECEIPT_SCAN_ALLOWED_MIMETYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);
const PAYMENT_RECEIPT_SCAN_MAX_FILE_BYTES = 10 * 1024 * 1024;
const INVOICE_SCAN_MAX_FILE_BYTES = 15 * 1024 * 1024;

/**
 * CP-PURCHASE-TRANSPARENCY K — un fallo de compras dejó de responder 200.
 *
 * Cada handler de este controller estaba envuelto en un `try/catch` que
 * terminaba en `return this.responseService.error(...)`. Ese método RETORNA el
 * sobre `{success:false, statusCode}` en vez de lanzarlo, y `AllExceptionsFilter`
 * solo corre cuando la excepción SALE del handler: la respuesta viajaba con el
 * status del decorador —**200 en los `@Get`/`@Patch`/`@Delete`, 201 en los
 * `@Post`**— y el status real enterrado en el cuerpo.
 *
 * Para el cliente eso es indistinguible de un éxito a nivel de transporte: el
 * `HttpClient` de Angular resuelve por la rama de éxito, el interceptor de
 * errores no se dispara, y el componente pinta un fallo como si fuera un dato.
 * Verificado en caliente antes del cambio: `PATCH /:id/receive` con una
 * transacción caída devolvía `HTTP/1.1 200 OK`.
 *
 * El `catch` re-lanzaba ya las `HttpException` (QUI-486), así que los rechazos
 * de negocio salían bien. Lo que se colaba era el fallo GENÉRICO —un P2028, un
 * timeout, un `PrismaClientValidationError`—, que es justo el caso en que el
 * operador más necesita saber que no pasó nada. Y de propina el envoltorio
 * copiaba `error.message` al cuerpo: el mensaje crudo de Prisma reproduce la
 * invocación completa con la ruta interna del fichero, los nombres de tabla y
 * columna y el `store_id` del tenant. El filtro global deja eso en el log del
 * servidor y NUNCA en la respuesta (ver `http-exception.filter.ts`), así que
 * quitar el envoltorio cierra además una fuga de información.
 *
 * Precondición verificada antes de tocar nada: ningún `throw new Error(...)`
 * crudo alcanza un handler de este controller.
 *   · `purchase-orders.service.ts` → 0 ocurrencias.
 *   · `invoice-scanner.service.ts` → 3, ninguna alcanzable desde una ruta HTTP:
 *     las dos de `scanPaymentFromImage()` solo las ve el processor de la cola,
 *     y la de `normalizeOcrResponse()` la ataja `scanInvoice()`, que la traduce
 *     a `VendixHttpException(INV_SCAN_INCOMPLETE)`.
 *   · `s3.service.ts` → 2, en `downloadFile()` y en la generación de favicons;
 *     de S3 aquí solo se usan `uploadFile`/`signUrl`/`deleteFile`.
 * El resto de servicios de la cadena (stock, costeo, seriales, auditoría,
 * settings, fiscal, cuentas por pagar, IVA, AI engine) tienen 0.
 *
 * Forma del arreglo: el `catch` SOLO sobrevive donde aporta contexto de
 * diagnóstico que la excepción no lleva (el id de la orden, el tamaño del
 * lote, el nombre del fichero). Ahí registra y **re-lanza crudo**. Donde no
 * aportaba nada más que traducir el error, el `try/catch` se eliminó entero.
 */
@Controller('store/orders/purchase-orders')
@UseGuards(PermissionsGuard)
export class PurchaseOrdersController {
  private readonly logger = new Logger(PurchaseOrdersController.name);

  constructor(
    private readonly purchaseOrdersService: PurchaseOrdersService,
    private readonly invoiceScannerService: InvoiceScannerService,
    private readonly responseService: ResponseService,
    // FASE TRACK B2 — cola dedicada `payment-receipt-scan` (registrada en
    // purchase-orders.module.ts). Calque del patrón expenses.
    @InjectQueue('payment-receipt-scan')
    private readonly paymentReceiptScanQueue: Queue<PaymentReceiptScanJob>,
    // QUI-855 paso 8a — cola `invoice-revalidate`.
    @InjectQueue('invoice-revalidate')
    private readonly invoiceRevalidateQueue: Queue<InvoiceRevalidateJob>,
    // Escaneo IA async de facturas de compra (cola `invoice-scan`).
    @InjectQueue('invoice-scan')
    private readonly invoiceScanQueue: Queue<InvoiceScanJob>,
    // Recepción asíncrona por lotes (cola `purchase-order-receive`).
    // @Optional solo para no romper los specs (construcción manual con 6
    // args y TestingModule sin este provider); en la app real Nest lo inyecta.
    @Optional()
    private readonly receiveQueueService?: PurchaseOrderReceiveQueueService,
    // QUI-1020: AI job monitor (global module). @Optional only so the specs
    // that build the controller by hand keep compiling; Nest always injects it.
    @Optional()
    private readonly aiJobMonitor?: AiJobMonitorService,
  ) {}

  @Post()
  @Permissions('store:orders:purchase_orders:create')
  async create(@Body() createPurchaseOrderDto: CreatePurchaseOrderDto) {
    try {
      const result = await this.purchaseOrdersService.create(
        createPurchaseOrderDto,
      );
      return this.responseService.created(
        result,
        'Orden de compra creada exitosamente',
      );
    } catch (error) {
      // QUI-486 — los errores de negocio DEBEN salir como HTTP 4xx. Ese
      // ticket arregló la mitad tipada re-lanzando toda `HttpException`; los
      // errores NO-HTTP seguían saliendo con status 201 y `success:false` en
      // el cuerpo, que es exactamente el mismo "falso éxito" un peldaño más
      // abajo. Ver la nota de CP-PURCHASE-TRANSPARENCY K en la cabecera de la
      // clase: ahora se registra y se re-lanza crudo, sin distinguir tipo.
      //
      // El `catch` se conserva solo por el log: el proveedor y el número de
      // líneas son el dato con el que se reconstruye qué se intentó crear, y
      // la excepción no lo lleva.
      this.logger.error(
        `Purchase order create failed (supplier=${createPurchaseOrderDto?.supplier_id ?? 'n/a'}, items=${createPurchaseOrderDto?.items?.length ?? 0}): ${error?.message || error}`,
        error?.stack,
      );
      throw error;
    }
  }

  @Get()
  @Permissions('store:orders:purchase_orders:read')
  async findAll(@Query() query: PurchaseOrderQueryDto) {
    const result = await this.purchaseOrdersService.findAll(query);
    if (result.data && result.meta) {
      return this.responseService.paginated(
        result.data,
        result.meta.total,
        result.meta.page,
        result.meta.limit,
        'Órdenes de compra obtenidas exitosamente',
      );
    }
    return this.responseService.success(
      result,
      'Órdenes de compra obtenidas exitosamente',
    );
  }

  @Get('draft')
  @Permissions('store:orders:purchase_orders:read')
  async findDrafts(@Query() query: PurchaseOrderQueryDto) {
    const result = await this.purchaseOrdersService.findByStatus(
      'draft',
      query,
    );
    return this.responseService.success(
      result,
      'Borradores de órdenes de compra obtenidos exitosamente',
    );
  }

  @Get('approved')
  @Permissions('store:orders:purchase_orders:read')
  async findApproved(@Query() query: PurchaseOrderQueryDto) {
    const result = await this.purchaseOrdersService.findByStatus(
      'approved',
      query,
    );
    return this.responseService.success(
      result,
      'Órdenes de compra aprobadas obtenidas exitosamente',
    );
  }

  @Get('pending')
  @Permissions('store:orders:purchase_orders:read')
  async findPending(@Query() query: PurchaseOrderQueryDto) {
    const result = await this.purchaseOrdersService.findPending(query);
    return this.responseService.success(
      result,
      'Órdenes de compra pendientes obtenidas exitosamente',
    );
  }

  @Get('supplier/:supplierId')
  @Permissions('store:orders:purchase_orders:read')
  async findBySupplier(
    @Param('supplierId') supplierId: string,
    @Query() query: PurchaseOrderQueryDto,
  ) {
    const result = await this.purchaseOrdersService.findBySupplier(
      +supplierId,
      query,
    );
    return this.responseService.success(
      result,
      'Órdenes de compra del proveedor obtenidas exitosamente',
    );
  }

  // ===== Invoice Scanner routes =====

  @Post('scan')
  @Permissions('store:orders:purchase_orders:create')
  @UseInterceptors(FileInterceptor('file'))
  async scanInvoice(
    @UploadedFile() file: Express.Multer.File,
    @Query('orderType') orderType?: 'retail' | 'ingredient',
  ) {
    try {
      if (!file) {
        throw new VendixHttpException(ErrorCodes.INV_SCAN_NO_FILE);
      }
      const allowedTypes = [
        'image/jpeg',
        'image/png',
        'image/webp',
        'application/pdf',
      ];
      if (!allowedTypes.includes(file.mimetype)) {
        throw new VendixHttpException(ErrorCodes.INV_SCAN_INVALID_FILE);
      }
      // Fase 4: route to the matching AI app profile. Mixed-line orders
      // are out of scope; the caller picks one profile per scan.
      const result = await this.invoiceScannerService.scanInvoice(
        file,
        orderType === 'ingredient' ? 'ingredient' : 'retail',
      );
      return this.responseService.success(
        result,
        'Factura escaneada exitosamente',
      );
    } catch (error) {
      // Ver la nota de CP-PURCHASE-TRANSPARENCY K en la cabecera de la clase.
      // Este catch era además el más estrecho del fichero: filtraba por
      // `VendixHttpException`, así que una `BadRequestException` de Nest
      // —la que levanta el `FileInterceptor` cuando el multipart viene mal—
      // también acababa dentro del sobre con status 200.
      //
      // El log se queda porque el tipo y el tamaño del fichero son lo único
      // que explica un OCR caído, y no viajan en la excepción.
      this.logger.error(
        `Invoice scan failed (mimetype=${file?.mimetype ?? 'n/a'}, size=${file?.size ?? 0}, profile=${orderType ?? 'retail'}): ${error?.message || error}`,
        error?.stack,
      );
      throw error;
    }
  }

  @Post('scan/match')
  @Permissions('store:orders:purchase_orders:create')
  async matchProducts(@Body() scanResult: any) {
    const result = await this.invoiceScannerService.matchProducts(scanResult);
    return this.responseService.success(
      result,
      'Coincidencias de productos encontradas',
    );
  }

  @Post('scan/confirm')
  @Permissions('store:orders:purchase_orders:create')
  @UseInterceptors(FileInterceptor('file'))
  async confirmScannedInvoice(
    @UploadedFile() file: Express.Multer.File,
    @Body() confirmDto: ConfirmScannedInvoiceDto,
  ) {
    try {
      const result = await this.invoiceScannerService.confirmAndCreatePO(
        confirmDto,
        file,
      );
      return this.responseService.created(
        result,
        'Orden de compra creada desde factura escaneada',
      );
    } catch (error) {
      // Ver la nota de CP-PURCHASE-TRANSPARENCY K en la cabecera de la clase.
      // Aquí el falso éxito era el más caro del fichero: `confirmAndCreatePO`
      // crea la orden y sus líneas dentro de una transacción; si se cae, el
      // modal de confirmación del escáner celebraba una OC que no existe.
      this.logger.error(
        `Scanned invoice confirmation failed (supplier=${confirmDto?.supplier_id ?? 'n/a'}, items=${confirmDto?.items?.length ?? 0}, hasFile=${!!file}): ${error?.message || error}`,
        error?.stack,
      );
      throw error;
    }
  }

  // ===== Escaneo IA async de facturas =====
  //   POST /scan/async         → 202 {job_id}
  //   GET  /scan/async/:jobId  → {status, result?, error?} (poll con IDOR)
  // Declaradas ANTES de cualquier `@Get(':id')` / `@Post(':id/...')`.

  @Post('scan/async')
  @Permissions('store:orders:purchase_orders:create')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: require('multer').memoryStorage(),
      limits: { fileSize: INVOICE_SCAN_MAX_FILE_BYTES },
    }),
  )
  async enqueueInvoiceScan(
    @UploadedFile() file: Express.Multer.File,
    @Query('orderType') orderType?: 'retail' | 'ingredient',
  ) {
    if (!file) {
      throw new VendixHttpException(ErrorCodes.INV_SCAN_NO_FILE);
    }
    const allowedTypes = [
      'image/jpeg',
      'image/png',
      'image/webp',
      'application/pdf',
    ];
    if (!allowedTypes.includes(file.mimetype)) {
      throw new VendixHttpException(ErrorCodes.INV_SCAN_INVALID_FILE);
    }

    const ctx = RequestContextService.getContext();
    const store_id = (ctx as any)?.store_id ?? undefined;
    const organization_id = (ctx as any)?.organization_id ?? undefined;
    const user_id = (ctx as any)?.user_id ?? undefined;
    if (store_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const request_id = (ctx as any)?.request_id ?? `invoice-scan-${randomUUID()}`;

    // S3 es el transporte al worker: aqui la subida NO es best-effort.
    let scanAttachment: InvoiceScanJob['scan_attachment'];
    try {
      scanAttachment = await this.purchaseOrdersService.uploadScanDocument(file);
    } catch (err: any) {
      this.logger.error(
        `Invoice scan upload failed: ${err?.message ?? err}`,
        err?.stack,
      );
      throw new VendixHttpException(ErrorCodes.UPLOAD_FAILED_001);
    }
    if (!scanAttachment?.key) {
      throw new VendixHttpException(ErrorCodes.UPLOAD_FAILED_001);
    }

    try {
      const job = await this.invoiceScanQueue.add(
        'scan',
        {
          store_id,
          organization_id,
          user_id,
          request_id,
          scan_attachment_key: scanAttachment.key,
          scan_attachment: scanAttachment,
          order_type: orderType === 'ingredient' ? 'ingredient' : 'retail',
          ...jobOrigin('http:compras/escanear-factura'),
        },
        {
          attempts: 2,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 50 },
        },
      );
      return this.responseService.success(
        { job_id: job.id },
        'Escaneo encolado',
      );
    } catch (err: any) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_001);
    }
  }

  @Get('scan/async/:jobId')
  @Permissions('store:orders:purchase_orders:create')
  async getInvoiceScanStatus(
    @Param('jobId') jobId: string,
  ): Promise<InvoiceScanJobStatusResult & Partial<AiJobStatusMeta>> {
    const job = await this.invoiceScanQueue.getJob(jobId);

    // 🔒 IDOR: job.returnvalue viene de Redis (no scoped-prisma). Mismo 404 que
    // un job inexistente para no filtrar existencia cross-tenant.
    const callerStoreId = RequestContextService.getContext()?.store_id as
      | number
      | undefined;
    if (
      !job ||
      callerStoreId == null ||
      job.data?.store_id !== callerStoreId
    ) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_002);
    }

    const state = await job.getState();
    return {
      status: state as any,
      result: (job.returnvalue as any) ?? undefined,
      error: job.failedReason ?? undefined,
      // QUI-1020: additive progress/timing/failure-class fields.
      ...(await this.aiJobMonitor?.describe(
        job,
        state,
        LEGACY_AI_SOURCES.invoiceScan,
        job.data,
        this.invoiceScanQueue,
      )),
    };
  }

  // ===== QUI-855 paso 8a — Revalidación con IA (async) =====
  //   POST /scan/revalidate         → 202 {job_id}
  //   GET  /scan/revalidate/:jobId  → {status, result?, error?} (poll con IDOR)
  // Declaradas ANTES de cualquier `@Get(':id')` / `@Post(':id/...')`.

  @Post('scan/revalidate')
  @Permissions('store:orders:purchase_orders:create')
  @HttpCode(HttpStatus.ACCEPTED)
  async enqueueInvoiceRevalidate(@Body() dto: RevalidateInvoiceDto) {
    const ctx = RequestContextService.getContext();
    const store_id = (ctx as any)?.store_id ?? undefined;
    const organization_id = (ctx as any)?.organization_id ?? undefined;
    const user_id = (ctx as any)?.user_id ?? undefined;
    if (store_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // La key debe colgar del prefijo de escaneos de ESTA tienda.
    const prefix = await this.purchaseOrdersService.getScanStoragePrefix();
    const key = dto.scan_attachment_key;
    if (
      // isSafeS3Key ya rechaza segmentos '..'; un `includes('..')` tumbaba
      // nombres legítimos como la captura de macOS «… a.m..png».
      !isSafeS3Key(key) ||
      !key.startsWith(`${prefix}/`)
    ) {
      throw new BadRequestException(
        'El documento escaneado no pertenece a esta tienda.',
      );
    }

    if (
      !dto.consolidated ||
      typeof dto.consolidated !== 'object' ||
      Array.isArray(dto.consolidated) ||
      Buffer.byteLength(JSON.stringify(dto.consolidated), 'utf8') >
        REVALIDATE_CONSOLIDATED_MAX_BYTES
    ) {
      throw new BadRequestException(
        'Los datos consolidados son inválidos o superan los 200 KB.',
      );
    }

    const request_id =
      (ctx as any)?.request_id ?? `invoice-revalidate-${randomUUID()}`;

    try {
      const job = await this.invoiceRevalidateQueue.add(
        'revalidate',
        {
          store_id,
          organization_id,
          user_id,
          request_id,
          scan_attachment_key: key,
          order_type: dto.order_type === 'ingredient' ? 'ingredient' : 'retail',
          consolidated: dto.consolidated,
          note: dto.note,
          ...jobOrigin('http:compras/revalidar-factura'),
        },
        {
          attempts: 2,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 50 },
        },
      );
      return this.responseService.success(
        { job_id: job.id },
        'Revalidación encolada',
      );
    } catch (err: any) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_001);
    }
  }

  @Get('scan/revalidate/:jobId')
  @Permissions('store:orders:purchase_orders:create')
  async getInvoiceRevalidateStatus(
    @Param('jobId') jobId: string,
  ): Promise<InvoiceRevalidateJobStatusResult & Partial<AiJobStatusMeta>> {
    const job = await this.invoiceRevalidateQueue.getJob(jobId);

    // 🔒 IDOR: job.returnvalue viene de Redis (no scoped-prisma). Mismo 404 que
    // un job inexistente para no filtrar existencia cross-tenant.
    const callerStoreId = RequestContextService.getContext()?.store_id as
      | number
      | undefined;
    if (
      !job ||
      callerStoreId == null ||
      job.data?.store_id !== callerStoreId
    ) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_002);
    }

    const state = await job.getState();
    return {
      status: state as any,
      result: (job.returnvalue as any) ?? undefined,
      error: job.failedReason ?? undefined,
      // QUI-1020: additive progress/timing/failure-class fields.
      ...(await this.aiJobMonitor?.describe(
        job,
        state,
        LEGACY_AI_SOURCES.invoiceRevalidate,
        job.data,
        this.invoiceRevalidateQueue,
      )),
    };
  }

  // ===== Recepción asíncrona por lotes de 100 (OC grandes) =====
  //   PATCH :id/receive/async       → 202 {job_id, total_lines, batches_total}
  //   GET   receive-jobs/:jobId     → {job_id, state, progress, result?, error?}
  // Declaradas ANTES de cualquier `@Get(':id')` / `@Post(':id/...')`.
  @Patch(':id/receive/async')
  @Permissions('store:orders:purchase_orders:receive')
  @HttpCode(HttpStatus.ACCEPTED)
  async enqueueReceive(
    @Param('id') id: string,
    @Body() dto: ReceivePurchaseOrderAsyncDto,
  ) {
    const result = await this.receiveQueueService!.enqueueReceive(
      +id,
      dto,
      'http:compras/recibir-por-lotes',
    );
    return this.responseService.success(result, 'Recepción encolada');
  }

  @Get('receive-jobs/:jobId')
  @Permissions('store:orders:purchase_orders:receive')
  async getReceiveJob(@Param('jobId') jobId: string) {
    const result = await this.receiveQueueService!.getReceiveJob(jobId);
    return this.responseService.success(result);
  }

  @Post('cost-preview')
  @Permissions('store:orders:purchase_orders:read')
  async getCostPreview(@Body() dto: CostPreviewDto) {
    const result = await this.purchaseOrdersService.getCostPreview(dto);
    return this.responseService.success(result, 'Preview de costos obtenido');
  }

  // Estática: declarada antes de cualquier `@Post(':id/...')`.
  @Post('new-item-conflicts')
  @Permissions('store:orders:purchase_orders:read')
  async getNewItemConflicts(@Body() dto: NewItemConflictsDto) {
    const result = await this.purchaseOrdersService.findNewItemConflicts(dto);
    return this.responseService.success(
      result,
      'Conflictos de líneas nuevas obtenidos',
    );
  }

  // Estática: declarada antes de cualquier `@Post(':id/...')`. Resuelve
  // (encuentra o crea) producto, variante, marca y categorías de un lote de
  // líneas nuevas FUERA de la transacción de la orden; HTTP 200 con el
  // detalle por fila (un error de una fila no tumba al resto).
  @Post('resolve-lines')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:orders:purchase_orders:create')
  async resolveLines(@Body() dto: ResolvePurchaseOrderLinesDto) {
    const result = await this.purchaseOrdersService.resolveLines(dto);
    return this.responseService.success(result, 'Líneas resueltas');
  }

  // QUI-1004 — estática, antes de `:id`. Valida sin escribir las filas de la
  // carga masiva de compras contra los productos existentes de la tienda: la
  // fila sin producto vuelve con `will_create` (la OC lo crea); solo la fila
  // sin SKU ni código de barras es error. HTTP 200 con detalle por fila.
  @Post('bulk/check-lines')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:orders:purchase_orders:create')
  async checkBulkLines(@Body() dto: CheckBulkPurchaseLinesDto) {
    const result = await this.purchaseOrdersService.checkBulkLines(dto);
    return this.responseService.success(result, 'Líneas validadas');
  }

  // ===== Sub-resource routes (BEFORE :id to avoid route conflicts) =====

  @Get(':id/receptions')
  @Permissions('store:orders:purchase_orders:read')
  async getReceptions(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.getReceptions(+id);
    return this.responseService.success(
      result,
      'Recepciones obtenidas exitosamente',
    );
  }

  @Get(':id/cost-summary')
  @Permissions('store:orders:purchase_orders:read')
  async getCostSummary(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.getCostSummary(+id);
    return this.responseService.success(
      result,
      'Resumen de costos obtenido exitosamente',
    );
  }

  @Get(':id/timeline')
  @Permissions('store:orders:purchase_orders:read')
  async getTimeline(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.getTimeline(+id);
    return this.responseService.success(
      result,
      'Timeline obtenido exitosamente',
    );
  }

  @Post(':id/attachments')
  @Permissions('store:orders:purchase_orders:attach')
  @UseInterceptors(FileInterceptor('file'))
  async addAttachment(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Body() dto: AddAttachmentDto,
  ) {
    try {
      if (!file) {
        // Esta guarda ni siquiera estaba en un `catch`: devolvía el sobre
        // directamente, así que subir el formulario sin fichero respondía
        // **HTTP 201 Created** con `success:false`. `MEDIA_FILE_REQUIRED_001`
        // es el código ya registrado para esto (400), el mismo que usan el
        // resto de subidas del repo.
        throw new VendixHttpException(ErrorCodes.MEDIA_FILE_REQUIRED_001);
      }
      const result = await this.purchaseOrdersService.addAttachment(
        +id,
        file,
        dto,
      );
      return this.responseService.created(
        result,
        'Archivo adjunto agregado exitosamente',
      );
    } catch (error) {
      // Ver la nota de CP-PURCHASE-TRANSPARENCY K en la cabecera de la clase.
      // El log conserva el nombre y el tamaño del fichero: un fallo de S3 no
      // los lleva, y sin ellos no se sabe qué adjunto quedó sin subir.
      this.logger.error(
        `Attachment upload failed (po=${id}, name=${file?.originalname ?? 'n/a'}, size=${file?.size ?? 0}): ${error?.message || error}`,
        error?.stack,
      );
      throw error;
    }
  }

  @Get(':id/attachments')
  @Permissions('store:orders:purchase_orders:read')
  async getAttachments(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.getAttachments(+id);
    return this.responseService.success(
      result,
      'Archivos adjuntos obtenidos exitosamente',
    );
  }

  @Delete(':id/attachments/:attachmentId')
  @Permissions('store:orders:purchase_orders:attach')
  async removeAttachment(
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    const result = await this.purchaseOrdersService.removeAttachment(
      +id,
      +attachmentId,
    );
    return this.responseService.success(
      result,
      'Archivo adjunto eliminado exitosamente',
    );
  }

  @Post(':id/payments')
  @Permissions('store:orders:purchase_orders:pay')
  async registerPayment(
    @Param('id') id: string,
    @Body() dto: RegisterPaymentDto,
  ) {
    try {
      const result = await this.purchaseOrdersService.registerPayment(+id, dto);
      return this.responseService.created(
        result,
        'Pago registrado exitosamente',
      );
    } catch (error) {
      // Ver la nota de CP-PURCHASE-TRANSPARENCY K en la cabecera de la clase.
      // Un pago que se cae y responde 201 es dinero que el operador da por
      // registrado: el monto y el método son lo que permite reconciliarlo
      // contra el extracto, y la excepción no los lleva.
      this.logger.error(
        `Purchase payment registration failed (po=${id}, amount=${dto?.amount ?? 'n/a'}, method=${dto?.payment_method ?? 'n/a'}): ${error?.message || error}`,
        error?.stack,
      );
      throw error;
    }
  }

  @Get(':id/payments')
  @Permissions('store:orders:purchase_orders:read')
  async getPayments(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.getPayments(+id);
    return this.responseService.success(result, 'Pagos obtenidos exitosamente');
  }

  // ===== Main :id route =====

  @Get(':id')
  @Permissions('store:orders:purchase_orders:read')
  async findOne(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.findOne(+id);
    return this.responseService.success(
      result,
      'Orden de compra obtenida exitosamente',
    );
  }

  @Patch(':id')
  @Permissions('store:orders:purchase_orders:update')
  async update(
    @Param('id') id: string,
    @Body() updatePurchaseOrderDto: UpdatePurchaseOrderDto,
  ) {
    const result = await this.purchaseOrdersService.update(
      +id,
      updatePurchaseOrderDto,
    );
    return this.responseService.updated(
      result,
      'Orden de compra actualizada exitosamente',
    );
  }

  @Patch(':id/approve')
  @Permissions('store:orders:purchase_orders:approve')
  async approve(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.approve(+id);
    return this.responseService.success(
      result,
      'Orden de compra aprobada exitosamente',
    );
  }

  /** Con el permiso de aprobar: responde la pregunta que frena la aprobación. */
  @Patch(':id/confirm-tax')
  @Permissions('store:orders:purchase_orders:approve')
  async confirmLineTaxes(
    @Param('id') id: string,
    @Body() dto: ConfirmLineTaxesDto,
  ) {
    const result = await this.purchaseOrdersService.confirmLineTaxes(+id, dto.lines);
    return this.responseService.success(result, 'IVA de la compra confirmado');
  }

  @Patch(':id/cancel')
  @Permissions('store:orders:purchase_orders:cancel')
  async cancel(@Param('id') id: string) {
    const result = await this.purchaseOrdersService.cancel(+id);
    return this.responseService.success(
      result,
      'Orden de compra cancelada exitosamente',
    );
  }

  @Patch(':id/receive')
  @Permissions('store:orders:purchase_orders:receive')
  async receive(@Param('id') id: string, @Body() dto: ReceivePurchaseOrderDto) {
    try {
      const result = await this.purchaseOrdersService.receive(+id, dto);
      return this.responseService.success(
        result,
        'Orden de compra recibida exitosamente',
      );
    } catch (error) {
      // QUI-486 — sin re-lanzar, la recepción fallida vuelve como HTTP 200 con
      // `success:false` y `po-receive-modal` la celebra con "Mercancia recibida
      // correctamente" sin que haya entrado una sola unidad. Ese es el origen
      // real de la "recepción silenciosa" del ticket.
      //
      // QUI-486 solo re-lanzaba `HttpException`, y por eso curaba los guards
      // (sobre-recepción, variantes) pero NO el caso peor: `receive()` corre
      // dentro de una transacción que mueve stock, escribe capas de costo y
      // emite eventos contables. Si ESA transacción se cae —un P2028, un
      // deadlock, un timeout— el error no es una `HttpException` y salía por
      // el envoltorio: 200, modal en verde, bodega intacta. Verificado en
      // caliente antes del cambio. Ahora se re-lanza crudo, sin filtrar tipo.
      this.logger.error(
        `Purchase order reception failed (po=${id}, lines=${dto?.items?.length ?? 0}, invoice=${dto?.supplier_invoice_number ?? 'n/a'}): ${error?.message || error}`,
        error?.stack,
      );
      throw error;
    }
  }

  @Delete(':id')
  @Permissions('store:orders:purchase_orders:delete')
  async remove(@Param('id') id: string) {
    try {
      await this.purchaseOrdersService.remove(+id);
      return this.responseService.deleted(
        'Orden de compra eliminada exitosamente',
      );
    } catch (error) {
      // Ver la nota de CP-PURCHASE-TRANSPARENCY K en la cabecera de la clase.
      // El borrado es irreversible: un 200 sobre un borrado que no ocurrió
      // hace que el operador quite la orden de su lista mental y no vuelva.
      this.logger.error(
        `Purchase order delete failed (po=${id}): ${error?.message || error}`,
        error?.stack,
      );
      throw error;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // FASE TRACK B2 — AI scan ASYNC para comprobantes de pago (POP)
  // ═══════════════════════════════════════════════════════════════
  // Calque de dispatch-notes (`receipt-scan`) y expenses (`scan`).
  //   POST /:id/payments/scan        → 202 {job_id}     (enqueue)
  //   GET  /:id/payments/scan/:jobId → {status, result?} (poll con IDOR)
  //
  // El controller es dueño del preprocess (sharp resize → dataUri) y del
  // enqueue; el processor (payment-receipt-scan.processor.ts) restaura
  // RequestContextService.run y llama InvoiceScannerService.scanPaymentFromImage.

  @Post(':id/payments/scan')
  @Permissions('store:orders:purchase_orders:create')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(
    FileInterceptor('file', {
      storage: require('multer').memoryStorage(),
      limits: { fileSize: PAYMENT_RECEIPT_SCAN_MAX_FILE_BYTES },
      fileFilter: (_req, file, cb) => {
        if (!PAYMENT_RECEIPT_SCAN_ALLOWED_MIMETYPES.has(file.mimetype)) {
          return cb(
            new BadRequestException(
              `Tipo de archivo no soportado: ${file.mimetype}`,
            ),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async enqueuePaymentReceiptScan(
    @Param('id') purchaseOrderId: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException(
        'Archivo requerido (campo "file", image/* hasta 10MB).',
      );
    }

    // 1. Preprocess at ENQUEUE (multer buffer no cruza la frontera de la cola).
    const { base64, mimeType } =
      await this.invoiceScannerService.prepareImage(file);
    const dataUri = `data:${mimeType};base64,${base64}`;

    // 2. Capturar contexto tenant para que el processor restaure el scope.
    const ctx = RequestContextService.getContext();
    const store_id = (ctx as any)?.store_id ?? undefined;
    const organization_id = (ctx as any)?.organization_id ?? undefined;
    const user_id = (ctx as any)?.user_id ?? undefined;
    const request_id =
      (ctx as any)?.request_id ?? `payment-scan-${randomUUID()}`;

    if (store_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // 3. Enqueue (calque exacto del patrón expenses/receipt-scan).
    try {
      const job = await this.paymentReceiptScanQueue.add(
        'scan',
        {
          dataUri,
          mimeType,
          context: { store_id, organization_id, user_id, request_id },
          ...jobOrigin('http:compras/escanear-comprobante-pago'),
        },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { count: 100 },
          removeOnFail: { count: 50 },
        },
      );
      return this.responseService.success(
        { job_id: job.id, purchase_order_id: Number(purchaseOrderId) },
        'Scan de comprobante encolado',
      );
    } catch (err: any) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_001);
    }
  }

  @Get(':id/payments/scan/:jobId')
  @Permissions('store:orders:purchase_orders:read')
  async getPaymentReceiptScanStatus(
    @Param('id') purchaseOrderId: string,
    @Param('jobId') jobId: string,
  ): Promise<PaymentReceiptScanJobStatusResult & Partial<AiJobStatusMeta>> {
    const job = await this.paymentReceiptScanQueue.getJob(jobId);

    // 🔒 IDOR (MANDATORY per vendix-ai-queue v2.2). job.returnvalue NO está
    // cubierto por scoped-prisma — viene de Redis. Devolver el mismo 404 que
    // un job inexistente para no filtrar existencia cross-tenant.
    const callerStoreId = RequestContextService.getContext()?.store_id as
      | number
      | undefined;
    if (
      !job ||
      callerStoreId == null ||
      job.data?.context?.store_id !== callerStoreId
    ) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_002);
    }

    const state = await job.getState();
    return {
      status: state as any,
      result: (job.returnvalue as any) ?? undefined,
      error: job.failedReason ?? undefined,
      // QUI-1020: additive progress/timing/failure-class fields.
      ...(await this.aiJobMonitor?.describe(
        job,
        state,
        LEGACY_AI_SOURCES.paymentReceiptScan,
        job.data?.context,
        this.paymentReceiptScanQueue,
      )),
    };
  }

  /**
   * QUI-647 — Configurar el plan de pago de una OC ya creada (PATCH).
   *
   * Permite desde el detalle de la OC elegir el modo (inmediato / abono
   * parcial / diferido / crédito con cuotas) y los montos/fechas asociados.
   * El service valida que la orden admita el cambio (no recibida/cerrada
   * y sin pagos reales que bloqueen) y aplica la matriz anti-doble-registro.
   */
  @Patch(':id/payment-plan')
  @Permissions('store:orders:purchase_orders:update')
  async configurePaymentPlan(
    @Param('id') id: string,
    @Body() dto: ConfigurePaymentPlanDto,
  ) {
    const order = await this.purchaseOrdersService.configurePaymentPlan(
      Number(id),
      dto,
      RequestContextService.getUserId(),
    );
    return this.responseService.created({
      data: order,
      message: 'Plan de pago actualizado exitosamente',
    });
  }
}
