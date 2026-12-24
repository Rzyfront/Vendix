import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResponseService } from '@common/responses/response.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { NoticeDeliveriesService } from '../../notifications/external/notice-deliveries.service';
import { ResendNoticeDto } from '../../notifications/external/dto/notice-recipients.dto';
import { CASH_CLOSE_REPORT_FLOW } from './close-notice.provider';

/** QUI-1379 · A quién le llegó un cierre y reenviarlo, desde su detalle. */
@Controller('store/cash-registers/sessions/:id/sends')
@UseGuards(PermissionsGuard)
export class CloseNoticeController {
  constructor(
    private readonly deliveries: NoticeDeliveriesService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:cash_registers:reports')
  async list(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(await this.view(id));
  }

  @Post()
  @HttpCode(200)
  @Permissions('store:cash_registers:reports')
  async resend(@Param('id', ParseIntPipe) id: number, @Body() dto: ResendNoticeDto) {
    const { store_id, user_id } = this.context();
    await this.deliveries.resend(CASH_CLOSE_REPORT_FLOW, store_id, id, user_id, dto.recipient_id);
    return this.response_service.success(await this.view(id), 'Cierre en camino');
  }

  private async view(id: number) {
    const { store_id } = this.context();
    const [enabled, sends] = await Promise.all([
      this.deliveries.isEnabled(store_id, CASH_CLOSE_REPORT_FLOW),
      this.deliveries.list(store_id, CASH_CLOSE_REPORT_FLOW, id),
    ]);
    return { enabled, sends };
  }

  private context(): { store_id: number; user_id: number | null } {
    const context = RequestContextService.getContext();
    if (!context?.store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return { store_id: context.store_id, user_id: context.user_id ?? null };
  }
}
