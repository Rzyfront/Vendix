import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { ResponseService } from '../../../common/responses/response.service';
import { OrgInvoicingService } from './invoicing.service';
import { QueryOrgInvoiceDto } from './dto/query-org-invoice.dto';
import { OrgInvoicingOperationsService } from './org-invoicing-operations.service';
import {
  OrgCreateCreditNoteDto,
  OrgCreateDebitNoteDto,
  OrgCreateInvoiceDto,
} from './dto/org-invoicing-operations.dto';

@Controller('organization/invoicing')
@UseGuards(PermissionsGuard)
export class OrgInvoicingController {
  constructor(
    private readonly invoicingService: OrgInvoicingService,
    private readonly responseService: ResponseService,
    private readonly operations: OrgInvoicingOperationsService,
  ) {}

  @Get('summary')
  @Permissions('organization:invoicing:read')
  async getSummary(@Query() query: QueryOrgInvoiceDto) {
    const data = await this.invoicingService.getSummary(query);
    return this.responseService.success(data, 'Resumen de facturación obtenido');
  }

  @Get('invoices')
  @Permissions('organization:invoicing:read')
  async findAll(@Query() query: QueryOrgInvoiceDto) {
    const result = await this.invoicingService.findAll(query);
    return this.responseService.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
      'Facturas obtenidas',
    );
  }

  @Get('invoices/:id')
  @Permissions('organization:invoicing:read')
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const storeId = storeIdRaw ? Number(storeIdRaw) : undefined;
    const data = await this.invoicingService.findOne(id, storeId);
    return this.responseService.success(data, 'Factura obtenida');
  }

  /** P1-1: signed URL of the stored PDF; the S3 key never reaches the client. */
  @Get('invoices/:id/pdf')
  @Permissions('organization:invoicing:read')
  async getPdf(
    @Param('id', ParseIntPipe) id: number,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const storeId = storeIdRaw ? Number(storeIdRaw) : undefined;
    const data = await this.invoicingService.getInvoicePdfUrl(id, storeId);
    return this.responseService.success(data, 'URL del PDF obtenida');
  }
  // ── F7a · operating from the organization (F7-R9) ─────────────────────
  // Every write names the establishment (body `store_id`, or the store of the
  // document in `:id`); a store or document of another organization is a 404.

  @Post('invoices')
  @Permissions('organization:invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createInvoice(@Body() dto: OrgCreateInvoiceDto) {
    const { invoice, replayed, store } = await this.operations.createInvoice(dto);
    return this.responseService.success(
      invoice,
      replayed
        ? 'Factura existente recuperada; consulta su estado antes de reintentar la emisión.'
        : `Factura creada en ${store.name}.`,
    );
  }

  @Post('support-documents')
  @Permissions('organization:invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createSupportDocument(@Body() dto: OrgCreateInvoiceDto) {
    const { invoice, replayed, store } =
      await this.operations.createSupportDocument(dto);
    return this.responseService.success(
      invoice,
      replayed
        ? 'Documento soporte existente recuperado; consulta su estado antes de reintentar la emisión.'
        : `Documento soporte creado en ${store.name}.`,
    );
  }

  @Post('invoices/:id/send')
  @Permissions('organization:invoicing:write')
  @HttpCode(HttpStatus.OK)
  async send(@Param('id', ParseIntPipe) id: number) {
    const data = await this.operations.send(id);
    return this.responseService.success(data, 'Documento enviado a la DIAN.');
  }

  @Get('invoices/:id/refund-options')
  @Permissions('organization:invoicing:read')
  async getRefundOptions(@Param('id', ParseIntPipe) id: number) {
    const data = await this.operations.refundOptions(id);
    return this.responseService.success(data, 'Reembolsos de la venta');
  }

  @Post('invoices/:id/credit-notes')
  @Permissions('organization:invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createCreditNote(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: OrgCreateCreditNoteDto,
  ) {
    const data = await this.operations.createCreditNote(id, dto);
    return this.responseService.success(data, 'Nota crédito creada.');
  }

  @Post('invoices/:id/debit-notes')
  @Permissions('organization:invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async createDebitNote(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: OrgCreateDebitNoteDto,
  ) {
    const data = await this.operations.createDebitNote(id, dto);
    return this.responseService.success(data, 'Nota débito creada.');
  }

  @Patch('invoices/:id/accept')
  @Permissions('organization:invoicing:write')
  async accept(@Param('id', ParseIntPipe) id: number) {
    const data = await this.operations.accept(id);
    return this.responseService.success(data, 'Factura aceptada.');
  }

  @Patch('invoices/:id/reject')
  @Permissions('organization:invoicing:write')
  async reject(@Param('id', ParseIntPipe) id: number) {
    const data = await this.operations.reject(id);
    return this.responseService.success(data, 'Factura rechazada.');
  }
}
