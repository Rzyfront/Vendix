import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { CrmChatActionsService } from './crm-chat-actions.service';
import {
  CreateCrmChatPaymentLinkDto,
  ShareCrmChatQuotationDto,
} from './dto/crm-chat-actions.dto';

/**
 * QUI-1218 · Actions of the inbox composer.
 *
 *   GET  /store/customers/crm/conversations/:id/payable-orders  orders with balance
 *   POST /store/customers/crm/conversations/:id/payment-link    create + send (202)
 *   POST /store/customers/crm/conversations/:id/quotation-share send a quotation (202)
 *
 * Same permission as answering the conversation; the service keeps the
 * inbox's assignment rule and the 24 h WhatsApp window.
 */
@Controller('store/customers/crm/conversations')
@UseGuards(PermissionsGuard)
export class CrmChatActionsController {
  constructor(
    private readonly service: CrmChatActionsService,
    private readonly response: ResponseService,
  ) {}

  @Get(':id/payable-orders')
  @Permissions('store:crm_inbox:manage')
  async payableOrders(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.payableOrders(id));
  }

  @Post(':id/payment-link')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('store:crm_inbox:manage')
  async paymentLink(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCrmChatPaymentLinkDto,
  ) {
    return this.response.success(
      await this.service.sendPaymentLink(id, dto),
      'Link de pago enviado',
    );
  }

  @Post(':id/quotation-share')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('store:crm_inbox:manage')
  async shareQuotation(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ShareCrmChatQuotationDto,
  ) {
    return this.response.success(
      await this.service.shareQuotation(id, dto),
      'Cotización enviada',
    );
  }
}
