import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { ChatBookingsService } from './chat-bookings.service';
import { ChatOrdersService, ChatOrderUser } from './chat-orders.service';
import { CreateChatBookingDto, CreateChatOrderDto, DraftChatOrderDto } from './dto/chat-orders.dto';

/**
 * QUI-1312 · Order from the selected messages of a conversation.
 *
 *   POST /store/customers/crm/conversations/:id/order-draft  proposal, creates nothing
 *   POST /store/customers/crm/conversations/:id/orders       creates the order
 *   POST /store/customers/crm/conversations/:id/bookings     creates the reservation (QUI-1516)
 *
 * The guard ORs permissions; the service requires the inbox, the POS and
 * creating orders together; a reservation, the inbox and creating reservations.
 */
@Controller('store/customers/crm/conversations')
@UseGuards(PermissionsGuard)
export class ChatOrdersController {
  constructor(
    private readonly service: ChatOrdersService,
    private readonly bookings: ChatBookingsService,
    private readonly response: ResponseService,
  ) {}

  @Post(':id/order-draft')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async draft(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DraftChatOrderDto,
    @Request() req: { user: ChatOrderUser },
  ) {
    return this.response.success(await this.service.draft(id, dto, req.user));
  }

  @Post(':id/orders')
  @Permissions('store:crm_inbox:manage')
  async create(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateChatOrderDto,
    @Request() req: { user: ChatOrderUser },
  ) {
    return this.response.success(
      await this.service.create(id, dto, req.user),
      'Orden creada',
    );
  }

  @Post(':id/bookings')
  @Permissions('store:crm_inbox:manage')
  async createBooking(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateChatBookingDto,
  ) {
    return this.response.success(
      await this.bookings.create(id, dto),
      'Reserva creada',
    );
  }
}
