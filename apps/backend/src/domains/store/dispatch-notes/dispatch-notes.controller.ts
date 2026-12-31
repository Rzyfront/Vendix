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
  Inject,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
  forwardRef,
  Optional,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { AiJobMonitorService } from '@common/ai-scan-jobs/ai-job-monitor.service';
import { LEGACY_AI_SOURCES } from '@common/ai-scan-jobs/ai-scan-sources';
import type { ReceiptScanJob } from './receipt-scan-job.interface';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { DispatchNotesService } from './dispatch-notes.service';
import { ReturnReplacementService } from './return-replacement.service';
import { CreateReplacementDto } from './dto/create-replacement.dto';
import {
  ReplacementRequestUser,
  userHasPermission,
  userMayCreateOrders,
} from './utils/return-replacement.util';
import { DispatchNoteFlowService } from './dispatch-note-flow/dispatch-note-flow.service';
// ADR-15 §4 (CP-pos-exclusive-tax-double-charge, unificación
// remisión-gateway) — `POST /:id/pdf` ya no llama a `DispatchNotePdfService`
// directo: pide el motor `pdf` del formato `dispatch_note` al gateway, que
// internamente sigue delegando en `DispatchNotePdfService` a través de
// `DispatchNotePdfRenderer` (ver `print-formats/providers/dispatch-note-pdf.renderer.ts`).
// El builder pdfkit y el papel que produce no cambian.
import { PrintGatewayService } from '../print-formats/services/print-gateway.service';
import {
  CreateDispatchNoteDto,
  UpdateDispatchNoteDto,
  DispatchNoteQueryDto,
  CreateFromOrderDto,
  CreateFromOrdersBatchDto,
  VoidDispatchNoteDto,
  DeliverDispatchNoteDto,
  DeliverFromOrderDto,
  ConfirmDispatchNoteDto,
  CreateTransferDispatchDto,
  CreateReturnDispatchDto,
  CreatePurchaseReceiptDispatchDto,
  UpdateDispatchNoteAddressDto,
  UpdateDispatchNoteCourierDto,
} from './dto';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { IndustryModuleGuard } from '../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../common/decorators/industry-module.decorator';

@Controller('store/dispatch-notes')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('orders_dispatch_notes')
export class DispatchNotesController {
  private static readonly RECEIPT_SCAN_ALLOWED_MIMETYPES = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ];

  private static readonly RECEIPT_SCAN_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

  constructor(
    private readonly dispatchNotesService: DispatchNotesService,
    private readonly dispatchNoteFlowService: DispatchNoteFlowService,
    private readonly returnReplacementService: ReturnReplacementService,
    // ADR-15 §4 — cruza el ciclo `DispatchNotesModule` ↔ `PrintFormatsModule`
    // (ver `dispatch-notes.module.ts`); `forwardRef` también en el punto de
    // inyección, como exige Nest para dependencias circulares de módulos.
    @Inject(forwardRef(() => PrintGatewayService))
    private readonly printGatewayService: PrintGatewayService,
    private readonly responseService: ResponseService,
    @Optional()
    @InjectQueue('receipt-scan')
    private readonly receiptScanQueue?: Queue<ReceiptScanJob>,
    @Optional()
    private readonly aiMonitor?: AiJobMonitorService,
  ) {}

  @Get()
  @Permissions('store:dispatch_notes:read')
  async findAll(@Query() query: DispatchNoteQueryDto) {
    const result = await this.dispatchNotesService.findAll(query);
    return this.responseService.success(
      result,
      'Remisiones obtenidas exitosamente',
    );
  }

  @Post()
  @Permissions('store:dispatch_notes:create')
  async create(@Body() dto: CreateDispatchNoteDto) {
    const result = await this.dispatchNotesService.create(dto);
    return this.responseService.created(result, 'Remisión creada exitosamente');
  }

  @Get('stats')
  @Permissions('store:dispatch_notes:read')
  async getStats() {
    const result = await this.dispatchNotesService.getStats();
    return this.responseService.success(
      result,
      'Estadísticas de remisiones obtenidas',
    );
  }

  @Get('by-order/:orderId')
  @Permissions('store:dispatch_notes:read')
  async getByOrder(@Param('orderId', ParseIntPipe) order_id: number) {
    const result = await this.dispatchNotesService.getByOrder(order_id);
    return this.responseService.success(
      result,
      'Remisiones por orden obtenidas exitosamente',
    );
  }

  @Post('from-order/:orderId')
  @Permissions('store:dispatch_notes:create')
  async createFromOrder(
    @Param('orderId', ParseIntPipe) order_id: number,
    @Body() dto: CreateFromOrderDto,
  ) {
    const result = await this.dispatchNotesService.createFromOrder(
      order_id,
      dto,
      { deliver_dishes: true },
    );
    return this.responseService.created(
      result,
      'Remisión creada desde orden exitosamente',
    );
  }

  /**
   * «Entrega completa» en una sola operación. Exige los permisos de los dos
   * pasos que reemplaza: entregar la remisión (guard) y crearla.
   */
  @Post('from-order/:orderId/deliver')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_notes:deliver')
  async deliverFromOrder(
    @Param('orderId', ParseIntPipe) order_id: number,
    @Body() dto: DeliverFromOrderDto,
    @Req() req: { user?: ReplacementRequestUser },
  ) {
    if (!userHasPermission(req?.user, 'store:dispatch_notes:create')) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    const result = await this.dispatchNotesService.deliverFromOrder(
      order_id,
      dto,
    );
    return this.responseService.success(result, 'Orden despachada');
  }

  /**
   * Vendix Repartos — Fase B5. Admin publica una orden al pool de repartidores
   * (carriers) de la tienda. Marca la orden como disponible (dispatch_pool_at)
   * y emite `order.awaiting_carrier` → notifica a los carriers. Idempotente.
   */
  @Post('orders/:orderId/send-to-dispatch')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_notes:create')
  async sendToDispatch(@Param('orderId', ParseIntPipe) order_id: number) {
    const result = await this.dispatchNotesService.sendToDispatchPool(order_id);
    return this.responseService.success(
      result,
      'Orden enviada al pool de despacho exitosamente',
    );
  }

  /**
   * Plan Despacho Economía — FASE 7 paso 23.
   * Crea remisiones en lote desde N órdenes con resultado parcial por orden.
   */
  @Post('from-orders')
  @Permissions('store:dispatch_notes:create')
  async createFromOrdersBatch(@Body() dto: CreateFromOrdersBatchDto) {
    const result = await this.dispatchNotesService.createFromOrdersBatch(dto);
    return this.responseService.success(
      result,
      result.partial
        ? 'Batch procesado con resultados parciales'
        : 'Batch procesado completamente',
    );
  }

  /**
   * Validación en lote sin crear (2 agregaciones, no N×M).
   */
  @Post('from-orders/validate')
  @Permissions('store:dispatch_notes:read')
  async validateFromOrdersBatch(@Body() body: { order_ids: number[] }) {
    const result = await this.dispatchNotesService.validateFromOrdersBatch(
      body?.order_ids ?? [],
    );
    return this.responseService.success(
      result,
      result.ok
        ? 'Todas las órdenes tienen stock suficiente'
        : 'Hay órdenes con problemas de stock',
    );
  }

  @Get('reports/pending')
  @Permissions('store:dispatch_notes:read')
  async getPendingInvoicing(@Query() query: DispatchNoteQueryDto) {
    const result = await this.dispatchNotesService.getPendingInvoicing(query);
    return this.responseService.success(
      result,
      'Reporte de remisiones pendientes de facturación obtenido',
    );
  }

  @Get('reports/by-customer')
  @Permissions('store:dispatch_notes:read')
  async getByCustomerReport(@Query() query: DispatchNoteQueryDto) {
    const result = await this.dispatchNotesService.getByCustomerReport(query);
    return this.responseService.success(
      result,
      'Reporte de remisiones por cliente obtenido',
    );
  }

  @Get('reports/profitability')
  @Permissions('store:dispatch_notes:read')
  async getProfitabilityReport(@Query() query: DispatchNoteQueryDto) {
    const result =
      await this.dispatchNotesService.getProfitabilityReport(query);
    return this.responseService.success(
      result,
      'Reporte de rentabilidad obtenido',
    );
  }

  // ── Bidirectional dispatch note endpoints ──────────────────────────

  /**
   * Create a transfer dispatch note (outbound transfer_out or inbound
   * transfer_in). Reuses the 'create' permission — internal gating by
   * direction/subtype is in the service (no separate inbound permission
   * to avoid a seed migration in v1).
   */
  @Post('transfer')
  @Permissions('store:dispatch_notes:create')
  async createTransfer(@Body() dto: CreateTransferDispatchDto) {
    const result = await this.dispatchNotesService.createTransfer(dto);
    return this.responseService.created(
      result,
      'Remisión de transferencia creada exitosamente',
    );
  }

  /**
   * Create a customer return dispatch note (inbound, subtype customer_return).
   * Reuses the 'create' permission — financial refund is decoupled (v1).
   */
  @Post('return')
  @Permissions('store:dispatch_notes:create')
  async createReturn(@Body() dto: CreateReturnDispatchDto) {
    const result = await this.dispatchNotesService.createReturn(dto);
    return this.responseService.created(
      result,
      'Remisión de devolución creada exitosamente',
    );
  }

  /**
   * Create a purchase receipt dispatch note (inbound, subtype purchase_receipt).
   * When purchase_order_id is present, delegates to PurchaseOrdersService.receive.
   * Reuses the 'create' permission.
   */
  @Post('purchase-receipt')
  @Permissions('store:dispatch_notes:create')
  async createPurchaseReceipt(@Body() dto: CreatePurchaseReceiptDispatchDto) {
    const result =
      await this.dispatchNotesService.createPurchaseReceipt(dto);
    return this.responseService.created(
      result,
      'Remisión de recepción de compra creada exitosamente',
    );
  }

  /**
   * R4c (async) — Enqueue an AI scan of a purchase receipt / supplier invoice
   * (multipart `file`). The image is preprocessed (sharp) INLINE here and the
   * heavy OCR + tenant-scoped catalog matching runs out-of-band in the
   * `receipt-scan` worker. Responds 202 with `{ job_id }`; the client then polls
   * `GET receipt-scan/:jobId` for the terminal `ScanReceiptResult`. Reuses the
   * dispatch-notes create permission. No persistence.
   */
  @Post('receipt-scan')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('store:dispatch_notes:create')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: DispatchNotesController.RECEIPT_SCAN_MAX_FILE_BYTES },
      fileFilter: (_req, file, cb) => {
        if (
          !DispatchNotesController.RECEIPT_SCAN_ALLOWED_MIMETYPES.includes(
            file.mimetype,
          )
        ) {
          return cb(
            new VendixHttpException(
              ErrorCodes.DISPATCH_RECEIPT_SCAN_INVALID_FILE,
            ),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async receiptScan(@UploadedFile() file?: Express.Multer.File) {
    const result = await this.dispatchNotesService.enqueueReceiptScan(file);
    return this.responseService.success(
      result,
      'Escaneo de recibo encolado exitosamente',
    );
  }

  /**
   * R4c (async) — Poll the status of a queued receipt scan. Returns
   * `{ status, result?, error? }` where `status` is the BullMQ lifecycle state
   * ('waiting' | 'active' | 'completed' | 'failed' | 'delayed'), `result` is the
   * unchanged `ScanReceiptResult` (only when completed), and `error` is the
   * failure reason (only when failed). Same create permission as the enqueue.
   */
  @Get('receipt-scan/:jobId')
  @Permissions('store:dispatch_notes:create')
  async receiptScanStatus(@Param('jobId') job_id: string) {
    const status =
      await this.dispatchNotesService.getReceiptScanJobStatus(job_id);
    // QUI-1020: additive AI-job meta. The service already validated the
    // tenant (404 for another store's job), so this never widens access.
    const job = await this.receiptScanQueue?.getJob(job_id);
    const result = job
      ? {
          ...status,
          ...(await this.aiMonitor?.describe(
            job,
            status.status,
            LEGACY_AI_SOURCES.receiptScan,
            job.data?.context,
            this.receiptScanQueue,
          )),
        }
      : status;
    return this.responseService.success(
      result,
      'Estado del escaneo de recibo obtenido',
    );
  }

  @Get(':id')
  @Permissions('store:dispatch_notes:read:one')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dispatchNotesService.findOne(id);
    // QUI-1127 fase 2 — original → devolución → reposición, and whether the
    // return can still be reused for a $0 replacement shipment.
    const return_replacement =
      await this.returnReplacementService.describe(result);
    return this.responseService.success(
      { ...result, return_replacement },
      'Remisión obtenida exitosamente',
    );
  }

  /**
   * QUI-1127 fase 2 — create the replacement of a partial-delivery return.
   * `:id` may be the return or the original remisión. `destination`:
   * `original_order` (default: $0 draft remisión annexed to the original
   * order), `new_order` (new sales order of the customer) or `standalone`
   * ($0 draft remisión linked only to the return).
   * 400 DISPATCH_NOTE_REPLACEMENT_NOT_ALLOWED when the destination is blocked.
   */
  @Post(':id/replacement')
  @Permissions('store:dispatch_notes:create')
  async createReplacement(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateReplacementDto,
    @Req() req: { user?: ReplacementRequestUser },
  ) {
    const destination = dto?.destination ?? 'original_order';
    // A new sales order is an order: it also needs the order-create permission.
    if (
      destination === 'new_order' &&
      !userMayCreateOrders(req?.user)
    ) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    const result = await this.returnReplacementService.create(id, destination);
    return this.responseService.created(
      result,
      result.destination === 'new_order'
        ? 'Orden de venta de reposición creada exitosamente'
        : 'Envío de reposición creado exitosamente',
    );
  }

  @Patch(':id')
  @Permissions('store:dispatch_notes:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDispatchNoteDto,
  ) {
    const result = await this.dispatchNotesService.update(id, dto);
    return this.responseService.updated(
      result,
      'Remisión actualizada exitosamente',
    );
  }

  /**
   * Re-snapshotear la dirección de entrega de una remisión. Independiente
   * del status: `customer_address` es solo display+mapa (no afecta inventario
   * ni contabilidad). Ver `updateCustomerAddressSnapshot` en el service.
   */
  @Patch(':id/address')
  @Permissions('store:dispatch_notes:update')
  async updateAddressSnapshot(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDispatchNoteAddressDto,
  ) {
    const result =
      await this.dispatchNotesService.updateCustomerAddressSnapshot(id, dto);
    return this.responseService.updated(
      result,
      'Dirección de remisión actualizada',
    );
  }

  /**
   * QUI-1023 — corrige el domiciliario de una remisión entregada/facturada.
   * Mismo permiso que entregar: quien registra el portador puede corregirlo.
   */
  @Patch(':id/courier')
  @Permissions('store:dispatch_notes:deliver')
  async updateCourier(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDispatchNoteCourierDto,
  ) {
    const result = await this.dispatchNotesService.updateCourierName(id, dto);
    return this.responseService.updated(
      result,
      'Domiciliario de la remisión actualizado',
    );
  }

  @Delete(':id')
  @Permissions('store:dispatch_notes:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    const removed = await this.dispatchNotesService.remove(id);
    // Sin ese borrador puede que ya no falte nada por salir: la orden se pone al día.
    await this.dispatchNoteFlowService.shipOrderSentInFull(removed);
    return this.responseService.deleted('Remisión eliminada exitosamente');
  }

  @Post(':id/confirm')
  @Permissions('store:dispatch_notes:confirm')
  async confirm(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ConfirmDispatchNoteDto,
  ) {
    const result = await this.dispatchNoteFlowService.confirm(id, dto);
    return this.responseService.success(
      result,
      'Remisión confirmada exitosamente',
    );
  }

  @Post(':id/deliver')
  @Permissions('store:dispatch_notes:deliver')
  async deliver(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DeliverDispatchNoteDto,
  ) {
    const result = await this.dispatchNoteFlowService.deliver(id, dto);
    return this.responseService.success(
      result,
      'Remisión entregada exitosamente',
    );
  }

  /**
   * Receive an inbound dispatch note (confirmed → received).
   * Reuses the 'deliver' permission — semantically equivalent (goods handed over).
   */
  @Post(':id/receive')
  @Permissions('store:dispatch_notes:deliver')
  async receive(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dispatchNoteFlowService.receive(id);
    return this.responseService.success(
      result,
      'Remisión recibida exitosamente',
    );
  }

  @Post(':id/void')
  @Permissions('store:dispatch_notes:void')
  async voidNote(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: VoidDispatchNoteDto,
  ) {
    const result = await this.dispatchNoteFlowService.void(id, dto);
    return this.responseService.success(
      result,
      'Remisión anulada exitosamente',
    );
  }

  @Post(':id/invoice')
  @Permissions('store:dispatch_notes:invoice')
  async invoice(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dispatchNoteFlowService.invoice(id);
    return this.responseService.success(
      result,
      'Remisión facturada exitosamente',
    );
  }

  @Post(':id/pdf')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_notes:print')
  async generatePdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
  ) {
    // ADR-15 §4 (unificación remisión-gateway) — el `storeId` sale de la
    // REMISIÓN, no del `RequestContext`. En el contexto el `store_id` puede
    // venir vacío (alcance ORGANIZACIÓN corre con `store_id: null`) y puede
    // apuntar a otra tienda que la emisora, con lo que el papel saldría con
    // un formato ajeno. La consulta va con alcance, así que quien no pueda
    // ver la remisión sigue sin poder imprimirla — la misma protección que
    // daba el riel viejo.
    const storeId = await this.dispatchNotesService.resolveStoreIdForPrint(id);

    const { pdf_buffer } = await this.printGatewayService.renderDocument(
      storeId,
      'dispatch_note',
      id,
      'pdf',
    );
    const buffer = pdf_buffer as Buffer;
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="remision-${id}.pdf"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }
}
