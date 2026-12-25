import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  ParseIntPipe,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  Res,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import {
  ModuleFlowGuard,
  RequireModuleFlow,
} from '../../../common/guards/module-flow.guard';
import { InvoicingService } from './invoicing.service';
import { OneShotEmissionService } from './one-shot-emission.service';
import { EmitOrderDto } from './dto/emit-order.dto';
import { ManualInvoiceEmissionService } from './manual-invoice-emission.service';
import { InvoiceFlowService } from './invoice-flow/invoice-flow.service';
import { CreditNotesService } from './credit-notes/credit-notes.service';
import { InvoicePdfService } from './services/invoice-pdf.service';
import { DianEventsService } from './services/dian-events.service';
import {
  PRINT_FORMATS,
  PrintFormat,
} from '../settings/interfaces/store-settings.interface';
import { ResponseService } from '../../../common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { CreateInvoiceDto } from './dto/create-invoice.dto';
import { UpdateInvoiceDto } from './dto/update-invoice.dto';
import { CorrectRejectedInvoiceDto } from './dto/correct-rejected-invoice.dto';
import { QueryInvoiceDto, QueryInvoiceStatsDto } from './dto/query-invoice.dto';
import { QueryExchangeRateDto } from './dto/query-exchange-rate.dto';
import {
  CreateCreditNoteDto,
  CreateDebitNoteDto,
} from './credit-notes/dto/create-credit-note.dto';
import { RegisterDianEventDto } from './dto/register-dian-event.dto';
import { NoteContextQueryDto } from './credit-notes/dto/note-context-query.dto';
import { PurchaseOrderSupportDocumentService } from './purchase-order-support/purchase-order-support-document.service';
import {
  SUPPORT_ATTACHMENT_MAX_BYTES,
  SupportDocumentsService,
} from './support-documents/support-documents.service';
import { CreatePurchaseOrderSupportDocumentDto } from './dto/create-purchase-order-support-document.dto';

/*
 * NOTA sobre el guard: hasta este cambio la clase no declaraba `PermissionsGuard`,
 * así que los `@Permissions` de abajo eran decoración inerte —Nest sólo los lee si
 * hay un guard que los consulte—. Verificado empíricamente: un usuario de rol
 * `cashier` sin un solo permiso `invoicing:*` obtenía 200 en las lecturas y
 * alcanzaba la capa de servicio en los `DELETE` (404 con `error_code` de dominio,
 * prueba de que la autorización no se evaluaba). No es un permiso nuevo ni una
 * restricción nueva: es hacer efectiva la que el archivo ya declaraba. Mismo
 * criterio que `pos/pos-fiscal.controller.ts`.
 */
@Controller('store/invoicing')
@UseGuards(PermissionsGuard)
export class InvoicingController {
  constructor(
    private readonly invoicing_service: InvoicingService,
    private readonly invoice_flow_service: InvoiceFlowService,
    private readonly credit_notes_service: CreditNotesService,
    private readonly invoice_pdf_service: InvoicePdfService,
    private readonly dian_events_service: DianEventsService,
    private readonly response_service: ResponseService,
    private readonly one_shot_emission: OneShotEmissionService,
    private readonly manual_emission: ManualInvoiceEmissionService,
    private readonly po_support_document: PurchaseOrderSupportDocumentService,
    private readonly support_documents: SupportDocumentsService,
  ) {}

  @Get()
  @Permissions('invoicing:read')
  async findAll(@Query() query_dto: QueryInvoiceDto) {
    const result = await this.invoicing_service.findAll(query_dto);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  // --- Static Routes (MUST be before :id) ---

  /**
   * ¿La ficha de este cliente alcanza para una factura nominativa? Misma regla
   * que la emisión de una orden (`evaluateOrderHolder`); el POS la consulta al
   * elegir cliente para avisar ANTES de cobrar.
   */
  @Get('holder-check')
  @Permissions('invoicing:read')
  async holderCheck(@Query('customer_id', ParseIntPipe) customer_id: number) {
    const result = await this.invoicing_service.getHolderCheck(customer_id);
    return this.response_service.success(result);
  }

  @Get('stats')
  @Permissions('invoicing:read')
  async getStats(@Query() query: QueryInvoiceStatsDto) {
    const result = await this.invoicing_service.getStats(
      query.date_from,
      query.date_to,
    );
    return this.response_service.success(result);
  }

  /**
   * Tasa de cambio oficial para el grupo `cac:PaymentExchangeRate` (FAR02-FAR07).
   *
   * SÓLO LEE. `invoicing:read` y no `:write` porque el formulario la consulta
   * mientras el usuario todavía está capturando: exigir permiso de escritura
   * dejaría el campo vacío para quien puede mirar una factura pero no crearla.
   *
   * Responde `rate: null` sin error en los tres casos legítimos en que no hay
   * tasa que declarar (COP, divisa ≠ USD sin cotización cruzada, `datos.gov.co`
   * caído). Ver `InvoicingService.getExchangeRateQuote`.
   */
  @Get('exchange-rate')
  @Permissions('invoicing:read')
  async getExchangeRate(@Query() query: QueryExchangeRateDto) {
    const result = await this.invoicing_service.getExchangeRateQuote(query);
    return this.response_service.success(result);
  }

  /**
   * Límite 5 UVT vigente para el documento equivalente POS (Art. 616-1 ET).
   *
   * El POS lo consulta para AVISAR antes de que el cajero llegue al tope; el
   * bloqueo real vive en la transacción de venta, así que este endpoint es una
   * ayuda de UI y no una autorización.
   */
  @Get('uvt-threshold')
  @Permissions('invoicing:read')
  async getUvtThreshold() {
    const result = await this.invoicing_service.getPosUvtThreshold();
    return this.response_service.success(result);
  }

  /**
   * Configuración AIU EFECTIVA de la tienda, resuelta con los mismos defaults
   * que aplica el motor de cálculo.
   *
   * Existe porque la base gravable AIU es indeducible desde el documento: bajo
   * E.T. art. 462-1 grava el AIU completo y bajo Decreto 1372/1992 grava sólo
   * la Utilidad, y el formulario no puede instruir al comerciante sin saber
   * cuál rige. Un texto fijo en la UI —cualquiera de los dos— le dice a la
   * mitad de las tiendas que graven mal, y como la DIAN acepta el documento el
   * error sólo aparece en una fiscalización.
   *
   * `invoicing:read` y NO `store:settings:read` a propósito: quien captura una
   * factura no necesariamente administra la tienda, y colgar esta lectura del
   * permiso de configuración dejaría el aviso en blanco justo para el perfil
   * que más lo necesita.
   */
  @Get('aiu-settings')
  @Permissions('invoicing:read')
  async getAiuSettings() {
    const result = await this.invoicing_service.getAiuSettingsView();
    return this.response_service.success(result);
  }

  // --- Documento soporte desde la orden de compra (QUI-684) ---
  // Rutas de 3+ segmentos bajo `purchase-orders/`: no chocan con `:id`, pero se
  // declaran con las estáticas para que ningún `:id/...` futuro las tape.

  @Get('purchase-orders/:purchaseOrderId/support-documents')
  @Permissions('invoicing:read')
  async getPurchaseOrderSupportDocuments(
    @Param('purchaseOrderId', ParseIntPipe) purchase_order_id: number,
  ) {
    const result =
      await this.po_support_document.getContextForPurchaseOrder(
        purchase_order_id,
      );
    return this.response_service.success(result);
  }

  @Get('purchase-orders/:purchaseOrderId/support-document-draft')
  @Permissions('invoicing:read')
  async getPurchaseOrderSupportDocumentDraft(
    @Param('purchaseOrderId', ParseIntPipe) purchase_order_id: number,
  ) {
    const result = await this.po_support_document.getDraft(purchase_order_id);
    return this.response_service.success(result);
  }

  @Post('purchase-orders/:purchaseOrderId/support-document')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createPurchaseOrderSupportDocument(
    @Param('purchaseOrderId', ParseIntPipe) purchase_order_id: number,
    @Body() create_dto: CreatePurchaseOrderSupportDocumentDto,
  ) {
    const { invoice, replayed } =
      await this.po_support_document.createFromPurchaseOrder(
        purchase_order_id,
        create_dto,
      );

    // Igual que `POST /store/invoicing`: recuperar nunca vuelve a emitir.
    if (replayed) {
      return this.response_service.success(
        { ...invoice, idempotency_replayed: true },
        'Documento soporte existente recuperado; consulta su estado antes de reintentar la emisión.',
      );
    }

    if (create_dto.emit_immediately === true) {
      const { invoice: emitted, emission } =
        await this.manual_emission.emitCreated(invoice);
      return this.response_service.success(
        { ...emitted, emission },
        emission.success
          ? 'Support document created and issued successfully'
          : 'Support document created; immediate emission failed',
      );
    }

    return this.response_service.success(
      invoice,
      'Support document created successfully',
    );
  }

  @Get('support-documents/form-options')
  @Permissions('invoicing:write')
  async getSupportFormOptions(@Query('on_date') on_date?: string) {
    return this.response_service.success(
      await this.support_documents.formOptions(on_date),
    );
  }

  /** QUI-1382 — qué le falta al proveedor para emitirle un documento soporte. */
  @Get('support-documents/suppliers/:supplierId/readiness')
  @Permissions('invoicing:read')
  async getSupportSupplierReadiness(
    @Param('supplierId', ParseIntPipe) supplier_id: number,
  ) {
    return this.response_service.success(
      await this.support_documents.supplierReadiness(supplier_id),
    );
  }

  @Post()
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() create_dto: CreateInvoiceDto) {
    if (create_dto.invoice_type === 'support_document') {
      await this.support_documents.assertSupplierReady(create_dto.supplier_id);
    }
    const options = {
      require_acquirer_email: create_dto.emit_immediately === true,
    };
    const { invoice: result, replayed } = create_dto.client_request_id
      ? await this.invoicing_service.createIdempotently(create_dto, options)
      : {
          invoice: await this.invoicing_service.create(create_dto, options),
          replayed: false,
        };

    // Recuperar nunca vuelve a validar/enviar. El primer POST puede seguir en vuelo.
    if (replayed) {
      return this.response_service.success(
        { ...result, idempotency_replayed: true },
        'Factura existente recuperada; consulta su estado antes de reintentar la emisión.',
      );
    }

    // `emit_immediately: true` — la factura YA está creada; acá se intenta
    // validar + enviar con los mismos métodos de los botones del detalle. Un
    // fallo de emisión NO cambia el 201: viaja en `emission` junto a la
    // factura tal como quedó (ver `ManualInvoiceEmissionService`). Sin el flag
    // esta rama no corre y la respuesta es idéntica a la de siempre.
    if (create_dto.emit_immediately === true) {
      const { invoice, emission } =
        await this.manual_emission.emitCreated(result);
      return this.response_service.success(
        { ...invoice, emission },
        emission.success
          ? 'Invoice created and issued successfully'
          : 'Invoice created; immediate emission failed',
      );
    }

    return this.response_service.success(
      result,
      'Invoice created successfully',
    );
  }

  /**
   * ¿ESTO VA A PASAR? — el veredicto ANTES de gastar el consecutivo.
   *
   * Recibe el MISMO `CreateInvoiceDto` que `POST /store/invoicing` y contesta
   * lo mismo que `GET /:id/emit-readiness`, salvo `invoice_id`,
   * `invoice_number` y `status`: no hay documento del que declararlos.
   *
   * NO ESCRIBE Y NO NUMERA. `buildDraftProjection` se detiene exactamente donde
   * `create()` llamaría a `generateNextNumber`, y el número que lleva la
   * proyección se calcula por lectura. Ésta es la respuesta a que hasta ahora
   * la única forma de saber si una factura podía emitirse fuera crearla — y si
   * no podía, el consecutivo autorizado ya estaba quemado y no se recupera.
   *
   * `@HttpCode(OK)`: es una consulta. Un 201 anunciaría un recurso creado.
   *
   * Permiso de ESCRITURA y no de lectura, al contrario que
   * `:id/emit-readiness`: acá el cuerpo es un documento por emitir, no una
   * factura existente, y quien no puede facturar no tiene por qué poder
   * ensayar contra la configuración fiscal de la tienda.
   */
  @Post('validate-draft')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async validateDraft(@Body() create_dto: CreateInvoiceDto) {
    // La proyección se pasa COMO FUNCIÓN: `getDraftEmitReadiness` atrapa los
    // rechazos de las puertas de datos y los devuelve como hallazgos.
    const result = await this.invoice_flow_service.getDraftEmitReadiness(() =>
      this.invoicing_service.buildDraftProjection(create_dto),
    );
    return this.response_service.success(result);
  }

  /**
   * Crear + prevalidar + emitir a la DIAN en una sola llamada (cualquier canal).
   * Cuerpo opcional `{ credit: { due_date, payment_means_code? } }`: factura a
   * crédito una orden sin cobrar (sin él, una orden con saldo responde 409).
   */
  @Post('orders/:orderId/emit')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async emitOrder(
    @Param('orderId', ParseIntPipe) order_id: number,
    @Body() body?: EmitOrderDto,
  ) {
    const result = await this.one_shot_emission.emitOrder(
      order_id,
      body?.credit,
      body?.allow_final_consumer ? { force_final_consumer: true } : undefined,
    );
    return this.response_service.success(result, result.message ?? undefined);
  }

  /** Igual que `orders/:orderId/emit`, para una cuenta del reparto financiero. */
  @Post('financial-accounts/:accountId/emit')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async emitFinancialAccount(
    @Param('accountId', ParseIntPipe) account_id: number,
  ) {
    const result =
      await this.one_shot_emission.emitFinancialAccount(account_id);
    return this.response_service.success(result, result.message ?? undefined);
  }

  @Post('from-order/:orderId')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createFromOrder(@Param('orderId', ParseIntPipe) order_id: number) {
    const result = await this.invoicing_service.createFromOrder(order_id);
    return this.response_service.success(
      result,
      'Invoice created from order successfully',
    );
  }

  @Post('from-financial-account/:accountId')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createFromFinancialAccount(
    @Param('accountId', ParseIntPipe) accountId: number,
  ) {
    const invoice =
      await this.invoicing_service.createFromFinancialAccount(accountId);
    return this.response_service.success(
      invoice,
      'Factura de cuenta creada correctamente',
    );
  }

  @Post('credit-notes')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createCreditNote(@Body() create_dto: CreateCreditNoteDto) {
    const result = await this.credit_notes_service.createCreditNote(create_dto);
    return this.response_service.success(
      result,
      'Credit note created successfully',
    );
  }

  @Post('debit-notes')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createDebitNote(@Body() create_dto: CreateDebitNoteDto) {
    const result = await this.credit_notes_service.createDebitNote(create_dto);
    return this.response_service.success(
      result,
      'Debit note created successfully',
    );
  }

  /**
   * Sample invoice in the requested paper format, so the merchant can check the
   * layout before saving the setting. Streams the PDF instead of persisting it:
   * no numbering is consumed and nothing is stored.
   *
   * Declared before the parameter routes, like every literal path in this
   * controller — `:id` would otherwise match `pdf-preview`.
   */
  @Get('pdf-preview')
  @Permissions('invoicing:read')
  async previewInvoicePdf(
    @Query('format') format: string | undefined,
    @Res() res: Response,
  ) {
    const requested = (format ?? 'letter') as PrintFormat;
    const safe_format: PrintFormat = PRINT_FORMATS.includes(requested)
      ? requested
      : 'letter';

    const buffer = await this.invoice_pdf_service.previewPdf(safe_format);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="muestra-${safe_format}.pdf"`,
    );
    res.send(buffer);
  }

  // --- Parameter Routes (MUST be last) ---
  //
  // Todos los `:id` de aquí abajo pasan por `ParseIntPipe`, igual que en
  // `DianConfigController`. Con `+id` a secas, un identificador no numérico se
  // convertía en `NaN` y viajaba hasta el campo `Int` de Prisma, que respondía
  // con `PrismaClientValidationError` — un 500 sobre lo que en realidad es una
  // petición mal formada. El mismo endpoint con un id numérico inexistente ya
  // contestaba 404, así que lo único que faltaba era rechazar el texto en la
  // puerta: el pipe devuelve 400 y el servicio nunca llega a verlo.

  @Get(':id/pdf')
  @Permissions('invoicing:read')
  async getInvoicePdf(@Param('id', ParseIntPipe) id: number) {
    const url = await this.invoice_pdf_service.getPdf(id);
    return this.response_service.success({ url });
  }

  @Post(':id/pdf/regenerate')
  @Permissions('invoicing:write')
  async regenerateInvoicePdf(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoice_pdf_service.generatePdf(id);
    return this.response_service.success(result, 'Invoice PDF regenerated');
  }

  /**
   * RADIAN document events (Res. 000085/2022). Registered against an invoice
   * DIAN already accepted; they never move the invoice's own state machine.
   */
  @Get(':id/events')
  @Permissions('invoicing:read')
  async listDianEvents(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dian_events_service.findByInvoice(id);
    return this.response_service.success(result);
  }

  @Post(':id/events')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async registerDianEvent(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RegisterDianEventDto,
  ) {
    const result = await this.dian_events_service.register(id, dto);
    return this.response_service.success(
      result,
      `Evento RADIAN ${dto.event_code} procesado`,
    );
  }

  /**
   * Qué le falta al documento para poder emitirse, sin cambiar nada.
   *
   * Se declara ANTES de `@Get(':id')` a propósito: Nest resuelve las rutas por
   * orden de declaración, y `:id` con un segmento extra no colisiona, pero
   * mantener las rutas específicas arriba es lo que evita que un `:id`
   * demasiado laxo se coma una ruta hermana el día que alguien la agregue.
   *
   * Es de lectura (`invoicing:read`): consultar si una factura está lista no
   * debería exigir permiso de escritura — quien la revisa no siempre es quien
   * la emite.
   */
  @Get(':id/emit-readiness')
  @Permissions('invoicing:read')
  async getEmitReadiness(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoice_flow_service.getEmitReadiness(id);
    return this.response_service.success(result);
  }

  /**
   * QUI-683 — consulta en vivo a la DIAN por la llave fiscal guardada (CUDS en
   * el documento soporte). Sólo lectura: no cambia el estado del documento.
   * Un id de otra tienda responde 404 (búsqueda con alcance de tienda).
   */
  @Get(':id/dian-status')
  @Permissions('invoicing:read')
  async getDianStatus(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoice_flow_service.getDianStatus(id);
    return this.response_service.success(result);
  }

  /**
   * NC/ND de una factura, para las cards de la orden
   * (CP-nc-nd-auto-orden-reembolso, A.2). Lectura: quien revisa no siempre emite.
   */
  @Get(':id/notes')
  @Permissions('invoicing:read')
  async listNotes(@Param('id', ParseIntPipe) id: number) {
    const result =
      await this.credit_notes_service.findNotesByRelatedInvoice(id);
    return this.response_service.success(result);
  }

  /** QUI-1370 — reembolsos de la venta por los que se pregunta en la nota crédito. */
  @Get(':id/refund-options')
  @Permissions('invoicing:read')
  async getRefundOptions(@Param('id', ParseIntPipe) id: number) {
    const result = await this.credit_notes_service.getRefundOptions(id);
    return this.response_service.success(result);
  }

  @Get(':id/note-context')
  @Permissions('invoicing:read')
  async getNoteContext(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: NoteContextQueryDto,
  ) {
    const result = await this.credit_notes_service.getNoteContext(
      id,
      query.note_type,
    );
    return this.response_service.success(result);
  }

  @Get(':id')
  @Permissions('invoicing:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoicing_service.findOne(id);
    return this.response_service.success(result);
  }

  // QUI-1114 — corrects a DIAN-rejected invoice (acquirer, codes and
  // descriptions; never amounts) before resending it with the same number.
  @Patch(':id/correct-rejected')
  @Permissions('invoicing:write')
  async correctRejected(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CorrectRejectedInvoiceDto,
  ) {
    const result = await this.invoicing_service.correctRejected(id, dto);
    return this.response_service.success(
      result,
      'Factura corregida. Ya puedes reenviarla a la DIAN.',
    );
  }

  // --- Documento soporte (QUI-1382) ---

  /** Corrige un documento soporte rechazado; conserva su número. */
  @Patch(':id/correct-support')
  @Permissions('invoicing:write')
  async correctSupport(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateInvoiceDto,
  ) {
    return this.response_service.success(
      await this.support_documents.correct(id, dto),
      'Documento corregido. Ya puedes reenviarlo a la DIAN.',
    );
  }

  /** Consulta la DIAN y termina un documento soporte que quedó en proceso. */
  @Post(':id/confirm-support')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async confirmSupport(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(
      await this.invoice_flow_service.confirmSupportDocument(id),
    );
  }

  @Get(':id/closed-declarations')
  @Permissions('invoicing:read')
  async getClosedDeclarations(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(
      await this.support_documents.closedDeclarations(id),
    );
  }

  @Get(':id/supplier-attachment')
  @Permissions('invoicing:read')
  async getSupplierAttachment(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(
      await this.support_documents.getAttachment(id),
    );
  }

  @Post(':id/supplier-attachment')
  @Permissions('invoicing:write')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: SUPPORT_ATTACHMENT_MAX_BYTES },
    }),
  )
  @HttpCode(HttpStatus.OK)
  async uploadSupplierAttachment(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.response_service.success(
      await this.support_documents.uploadAttachment(id, file),
      'Soporte del proveedor guardado',
    );
  }

  @Patch(':id')
  @Permissions('invoicing:write')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() update_dto: UpdateInvoiceDto,
  ) {
    const result = await this.invoicing_service.update(id, update_dto);
    return this.response_service.success(
      result,
      'Invoice updated successfully',
    );
  }

  // Validar numera el borrador sin número y gasta un consecutivo DIAN que no
  // se devuelve: conserva la guarda de área como la emisión (P2-2, F1-R3).
  @Patch(':id/validate')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  async validate(@Param('id', ParseIntPipe) id: number) {
    await this.invoicing_service.assertPersistedAcquirerEmail(id);
    const result = await this.invoice_flow_service.validate(id);
    return this.response_service.success(
      result,
      'Invoice validated successfully',
    );
  }

  /**
   * Emite de una una NC/ND en borrador: valida y envía en una sola llamada
   * (CP-nc-nd-auto-orden-reembolso, A.1). No numera ni acepta otros tipos —
   * ver `CreditNotesService.issueNote`. El flujo manual queda intacto.
   */
  @Post(':id/issue')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.OK)
  async issueNote(@Param('id', ParseIntPipe) id: number) {
    const result = await this.credit_notes_service.issueNote(id);
    return this.response_service.success(result, 'Note issued successfully');
  }

  @Patch(':id/send')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  async send(@Param('id', ParseIntPipe) id: number) {
    await this.invoicing_service.assertPersistedAcquirerEmail(id);
    const result = await this.invoice_flow_service.send(id);
    return this.response_service.success(result, 'Invoice sent successfully');
  }

  @Patch(':id/accept')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  async accept(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoice_flow_service.accept(id);
    return this.response_service.success(
      result,
      'Invoice accepted successfully',
    );
  }

  @Patch(':id/reject')
  @UseGuards(ModuleFlowGuard)
  @RequireModuleFlow('invoicing')
  @Permissions('invoicing:write')
  async reject(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoice_flow_service.reject(id);
    return this.response_service.success(
      result,
      'Invoice rejected successfully',
    );
  }

  @Patch(':id/cancel')
  @Permissions('invoicing:write')
  async cancel(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoice_flow_service.cancel(id);
    return this.response_service.success(
      result,
      'Invoice cancelled successfully',
    );
  }

  @Patch(':id/void')
  @Permissions('invoicing:write')
  async voidInvoice(@Param('id', ParseIntPipe) id: number) {
    const result = await this.invoice_flow_service.void(id);
    return this.response_service.success(result, 'Invoice voided successfully');
  }

  @Delete(':id')
  @Permissions('invoicing:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.invoicing_service.remove(id);
    return this.response_service.success(null, 'Invoice deleted successfully');
  }
}
