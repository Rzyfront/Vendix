import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Request,
  HttpCode,
  HttpStatus,
  UseGuards,
  Sse,
  MessageEvent,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { Observable } from 'rxjs';
import { SessionsService } from './sessions.service';
import { MovementsService } from '../movements/movements.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { OpenSessionDto } from '../dto/open-session.dto';
import { CloseSessionDto } from '../dto/close-session.dto';
import { CreateMovementDto } from '../dto/create-movement.dto';
import { QuerySessionDto } from '../dto/query-session.dto';
import { ExplainReversalDto, SessionReversalsQueryDto } from '../dto/session-reversals.dto';
import { SessionReversalsService } from './session-reversals.service';
import { SessionProductsQueryDto } from '../dto/session-products-query.dto';
import { buildReportBuffer } from '@common/reports/report-builder';
import {
  buildReportFilename,
  sendXlsxReport,
} from '@common/reports/report-response.util';
import type { ReportColumn } from '@common/reports/report-column.types';
import { toSessionProductSheetRow } from '../../analytics/services/session-product-sales.calculator';

/** QUI-1288 — columnas del Excel de «Productos vendidos» (mismas que la pantalla). */
export const SESSION_PRODUCTS_XLSX_COLUMNS: ReportColumn[] = [
  { key: 'product', header: 'Producto', type: 'text', width: 36 },
  { key: 'sku', header: 'SKU', type: 'text' },
  { key: 'unit', header: 'Unidad', type: 'text' },
  { key: 'sold_quantity', header: 'Vendido', type: 'number' },
  { key: 'returned_quantity', header: 'Devuelto', type: 'number' },
  { key: 'net_quantity', header: 'Neto', type: 'number' },
  { key: 'gross_amount', header: 'Monto bruto', type: 'currency' },
  { key: 'discount_amount', header: 'Descuentos', type: 'currency' },
  { key: 'tax_amount', header: 'Impuestos', type: 'currency' },
  { key: 'net_amount', header: 'Monto neto', type: 'currency' },
  { key: 'returned_amount', header: 'Devoluciones', type: 'currency' },
];

@Controller('store/cash-registers/sessions')
@UseGuards(PermissionsGuard)
export class SessionsController {
  constructor(
    private readonly sessions_service: SessionsService,
    private readonly movements_service: MovementsService,
    private readonly response_service: ResponseService,
    private readonly session_reversals: SessionReversalsService,
  ) {}

  // --- Static routes FIRST ---

  @Get('active')
  @Permissions('store:cash_registers:read')
  async getActiveSession(@Request() req: any) {
    const session = await this.sessions_service.getActiveSession(req.user.id);
    return this.response_service.success(session);
  }

  @Post('open')
  @Permissions('store:cash_registers:open_session')
  @HttpCode(HttpStatus.CREATED)
  async openSession(@Body() dto: OpenSessionDto) {
    const session = await this.sessions_service.openSession(dto);
    return this.response_service.success(
      session,
      'Session opened successfully',
    );
  }

  @Get()
  @Permissions('store:cash_registers:read')
  async findAll(@Query() query: QuerySessionDto) {
    const result = await this.sessions_service.findAll(query);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Get('difference-total')
  @Permissions('store:cash_registers:read')
  async getDifferenceTotal() {
    return this.response_service.success(
      await this.sessions_service.getDifferenceTotal(),
    );
  }

  // --- SSE routes ---

  @Sse(':id/ai-summary')
  @Permissions('store:cash_registers:read')
  streamAISummary(
    @Param('id') id: string,
    @Query('regenerate') regenerate?: string,
  ): Observable<MessageEvent> {
    return this.sessions_service.streamClosingSummary(+id, {
      regenerate: regenerate === 'true',
    });
  }

  // --- Parameter routes AFTER ---

  @Get(':id')
  @Permissions('store:cash_registers:read')
  async findOne(@Param('id') id: string) {
    const session = await this.sessions_service.findOne(+id);
    // QUI-1171 — caja abierta con cierre ciego: solo movimientos manuales.
    const movements = await this.sessions_service.visibleMovements(
      session.status,
      session.movements,
    );
    return this.response_service.success({ ...session, movements });
  }

  @Get(':id/report')
  @Permissions('store:cash_registers:reports')
  async getReport(@Param('id') id: string) {
    const report = await this.sessions_service.getSessionReport(+id);
    return this.response_service.success(report);
  }

  @Get(':id/cash-summary')
  @Permissions('store:cash_registers:read')
  async getCashSummary(@Param('id') id: string) {
    // QUI-1171 — con «Cierre de caja ciego» el esperado no viaja al navegador.
    await this.sessions_service.assertCashSummaryAvailable();
    const summary = await this.sessions_service.getCashSummary(+id);
    return this.response_service.success(summary);
  }

  @Get(':id/close-report')
  @Permissions('store:cash_registers:read')
  async getCloseReport(@Param('id') id: string) {
    const report = await this.sessions_service.getCloseReport(+id);
    return this.response_service.success(report);
  }

  /** QUI-1288 — productos vendidos en la sesión (mismo permiso que el cierre). */
  @Get(':id/products')
  @Permissions('store:cash_registers:read')
  async getSessionProducts(
    @Param('id') id: string,
    @Query() query: SessionProductsQueryDto,
  ) {
    const result = await this.sessions_service.getSessionProducts(+id, query);
    return this.response_service.success(result);
  }

  /** QUI-1288 — Excel con las mismas filas, búsqueda y orden de la pantalla. */
  @Get(':id/products/export')
  @Permissions('store:cash_registers:read')
  async exportSessionProducts(
    @Param('id') id: string,
    @Query() query: SessionProductsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.sessions_service.getSessionProducts(+id, query);
    const tz = await this.sessions_service.getStoreTimezone();
    const t = result.visible_totals;
    const buffer = await buildReportBuffer({
      sheets: [
        {
          name: 'Productos vendidos',
          columns: SESSION_PRODUCTS_XLSX_COLUMNS,
          rows: result.rows.map(toSessionProductSheetRow),
          tz,
          totals: {
            product: 'TOTAL',
            // Con unidades mezcladas (und y kg) las cantidades no se suman:
            // celda vacía, igual que el pie de la pantalla.
            sold_quantity: t.mixed_units ? null : t.sold_quantity,
            returned_quantity: t.mixed_units ? null : t.returned_quantity,
            net_quantity: t.mixed_units ? null : t.net_quantity,
            gross_amount: t.gross_amount,
            discount_amount: t.discount_amount,
            tax_amount: t.tax_amount,
            net_amount: t.net_amount,
            returned_amount: t.returned_amount,
          },
        },
      ],
    });
    sendXlsxReport(
      res,
      buffer,
      buildReportFilename(`productos_sesion_${result.session.id}`, { tz }),
    );
  }

  /**
   * QUI-1378 — órdenes canceladas o devueltas de la sesión, por páginas. Mismo
   * permiso y misma compuerta de cierre ciego que el reporte del cierre.
   */
  @Get(':id/reversals')
  @Permissions('store:cash_registers:read')
  async getReversals(
    @Param('id') id: string,
    @Query() query: SessionReversalsQueryDto,
  ) {
    await this.assertReversalsAvailable(+id);
    return this.response_service.success(await this.session_reversals.list(+id, query));
  }

  /**
   * QUI-1378 — aclara qué se hizo con un producto entregado y cancelado. Mismo
   * permiso que cancelar un producto ya entregado; no mueve inventario.
   */
  @Post(':id/reversals/:key/explanation')
  @Permissions('store:orders:order_flow:cancel_delivered')
  @HttpCode(HttpStatus.CREATED)
  async explainReversal(
    @Param('id') id: string,
    @Param('key') key: string,
    @Body() dto: ExplainReversalDto,
  ) {
    await this.assertReversalsAvailable(+id);
    await this.session_reversals.explain(+id, key, dto);
    return this.response_service.success(null, 'Explicación guardada');
  }

  private async assertReversalsAvailable(id: number): Promise<void> {
    const status = await this.sessions_service.getSessionStatus(id);
    await this.sessions_service.assertCloseReportAvailable(status);
  }

  @Get(':id/pending-orders')
  @Permissions('store:cash_registers:read')
  async getPendingOrders(
    @Param('id') id: string,
    @Query() query: QuerySessionDto,
  ) {
    const result = await this.sessions_service.getPendingOrders(+id, query);
    return this.response_service.success(result);
  }

  @Post(':id/close')
  @Permissions('store:cash_registers:close_session')
  @HttpCode(HttpStatus.OK)
  async closeSession(@Param('id') id: string, @Body() dto: CloseSessionDto) {
    // QUI-1171 — cierre ciego: la respuesta confirma el cierre sin montos.
    const blind_close = await this.sessions_service.isBlindClose();
    const session = await this.sessions_service.closeSession(+id, dto, {
      blind_close,
    });
    const body = blind_close
      ? this.sessions_service.toBlindCloseResult(session)
      : session;
    return this.response_service.success(
      body,
      'Session closed successfully',
    );
  }

  @Post(':id/suspend')
  @Permissions('store:cash_registers:close_session')
  @HttpCode(HttpStatus.OK)
  async suspendSession(@Param('id') id: string) {
    const session = await this.sessions_service.suspendSession(+id);
    return this.response_service.success(
      session,
      'Session suspended successfully',
    );
  }

  // --- Movement sub-resource ---

  @Get(':sessionId/movements')
  @Permissions('store:cash_registers:movements')
  async getMovements(@Param('sessionId') sessionId: string) {
    // QUI-1171 — caja abierta con cierre ciego: solo movimientos manuales.
    const movements =
      await this.sessions_service.getVisibleSessionMovements(+sessionId);
    return this.response_service.success(movements);
  }

  @Post(':sessionId/movements')
  @Permissions('store:cash_registers:movements')
  @HttpCode(HttpStatus.CREATED)
  async createMovement(
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateMovementDto,
  ) {
    const movement = await this.movements_service.createManualMovement(
      +sessionId,
      dto,
    );
    return this.response_service.success(
      movement,
      'Movement recorded successfully',
    );
  }
}
