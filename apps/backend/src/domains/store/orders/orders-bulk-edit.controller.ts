import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { sendXlsxReport } from '@common/reports/report-response.util';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { OrderQueryDto } from './dto';
import {
  BulkEditOrdersDto,
  BulkEditOrdersPreviewDto,
  BulkExportOrdersDto,
  BulkOrderDocumentsDto,
  BulkOrderEditAction,
  MAX_BULK_ORDERS_SELECTION,
} from './dto/bulk-edit-orders.dto';
import { OrdersBulkEditService } from './orders-bulk-edit.service';
import { OrdersService } from './orders.service';

/** Permiso del cambio de una en una: en lote se exige el mismo, además. */
const ACTION_PERMISSION: Record<BulkOrderEditAction, string> = {
  seller: 'store:orders:seller:update',
  carrier: 'store:dispatch_routes:create',
  schedule: 'store:scheduled_orders:reschedule',
  note: 'store:orders:update',
};

interface AuthorizedRequest {
  user?: {
    roles?: string[];
    permissions?: Array<{ name?: string; status?: string }>;
  };
}

/**
 * QUI-1412 — selección completa del filtro, listas para filtrar, Excel de lo
 * seleccionado, otros documentos y las acciones que cambian un dato de la
 * orden. Mismo prefijo que `OrdersBulkController`, que conserva las
 * transiciones, la ruta y los tiquetes.
 */
@Controller('store/orders/bulk')
@UseGuards(PermissionsGuard)
export class OrdersBulkEditController {
  constructor(
    private readonly bulkEdit: OrdersBulkEditService,
    private readonly ordersService: OrdersService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('options')
  @Permissions('store:orders:read')
  async options() {
    return this.responseService.success(
      await this.bulkEdit.options(),
      'Listas de la edición masiva de órdenes',
    );
  }

  /** Exactamente las órdenes del filtro, sin paginar. */
  @Get('selection')
  @Permissions('store:orders:read')
  async selection(@Query() query: OrderQueryDto) {
    return this.responseService.success(
      await this.ordersService.listSelection(query, MAX_BULK_ORDERS_SELECTION),
      'Órdenes del filtro',
    );
  }

  @Post('export')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:orders:read')
  @Header('Cache-Control', 'no-store')
  async export(
    @Body() dto: BulkExportOrdersDto,
    @Req() request: AuthorizedRequest,
    @Res() res: Response,
  ): Promise<void> {
    this.assertNamed(request, 'store:orders:read');
    const { buffer, filename } = await this.ordersService.exportReport(
      new OrderQueryDto(),
      dto.ids,
    );
    sendXlsxReport(res, buffer, filename);
  }

  /** Remisiones, tiquetes de despacho o comandas que ya existen. */
  @Post('documents')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:orders:bulk_print')
  async documents(
    @Body() dto: BulkOrderDocumentsDto,
    @Req() request: AuthorizedRequest,
  ) {
    this.assertNamed(request, 'store:orders:bulk_print');
    return this.responseService.success(
      await this.bulkEdit.documents(dto),
      'Documentos de las órdenes',
    );
  }

  /** Vista previa: no escribe nada. */
  @Post('edit/preview')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:orders:bulk_update')
  async previewEdit(
    @Body() dto: BulkEditOrdersPreviewDto,
    @Req() request: AuthorizedRequest,
  ) {
    this.assertCanEdit(request, dto.action);
    return this.responseService.success(
      await this.bulkEdit.preview(dto),
      'Vista previa de la edición masiva',
    );
  }

  @Post('edit')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:orders:bulk_update')
  async edit(
    @Body() dto: BulkEditOrdersDto,
    @Req() request: AuthorizedRequest,
  ) {
    this.assertCanEdit(request, dto.action);
    const result = await this.bulkEdit.apply(dto);
    return this.responseService.updated(
      result,
      result.failed > 0
        ? 'Edición masiva completada con algunos errores'
        : 'Edición masiva completada exitosamente',
    );
  }

  private assertCanEdit(
    request: AuthorizedRequest,
    action: BulkOrderEditAction,
  ): void {
    this.assertNamed(request, 'store:orders:bulk_update');
    this.assertNamed(request, ACTION_PERMISSION[action]);
  }

  /**
   * `PermissionsGuard` también acepta por ruta, y `store:orders:create` cubre
   * cualquier POST bajo órdenes: aquí se exige el permiso por su nombre. Mismo
   * refuerzo que `OrdersBulkController`.
   */
  private assertNamed(request: AuthorizedRequest, required: string): void {
    if (request.user?.roles?.includes(UserRole.SUPER_ADMIN)) return;
    const granted = request.user?.permissions?.some(
      (perm) => perm?.name === required && perm?.status === 'active',
    );
    if (!granted) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
  }
}
