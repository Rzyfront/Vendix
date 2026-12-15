import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { CreateCustomerDto } from '../../dto/create-customer.dto';
import { LinkCrmConversationCustomerDto } from './crm-conversation-customer.dto';
import { CrmConversationCustomerService } from './crm-conversation-customer.service';

/**
 * QUI-1256 · Customer of an inbox conversation.
 *
 *   POST /store/customers/crm/conversations/:id/customer/detect  find it by the contact
 *   POST /store/customers/crm/conversations/:id/customer/link    choose an existing one
 *   POST /store/customers/crm/conversations/:id/customer         create it and link it
 *
 * Creating asks for the permission to create customers; the service also
 * checks the one to manage the inbox.
 */
@Controller('store/customers/crm/conversations/:id/customer')
@UseGuards(PermissionsGuard)
export class CrmConversationCustomerController {
  constructor(
    private readonly service: CrmConversationCustomerService,
    private readonly response: ResponseService,
  ) {}

  @Post('detect')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:read')
  async detect(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.detect(id));
  }

  @Post('link')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async link(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LinkCrmConversationCustomerDto,
  ) {
    return this.response.success(
      await this.service.link(id, dto.customer_id),
      'Conversación vinculada al cliente',
    );
  }

  @Post()
  @Permissions('store:customers:create')
  async create(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCustomerDto,
  ) {
    return this.response.created(
      await this.service.create(id, dto),
      'Cliente creado y vinculado a la conversación',
    );
  }
}
