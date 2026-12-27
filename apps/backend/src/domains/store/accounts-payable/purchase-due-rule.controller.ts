import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { ResponseService } from '../../../common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import {
  SavePurchaseDueRuleDto,
  SetPurchaseDueRuleDto,
} from './dto/purchase-due-rule.dto';
import { PurchaseDueRuleService } from './services/purchase-due-rule.service';

/** QUI-1453 — cuándo vence una compra a cuotas: la tienda y cada compra. */
@ApiTags('Purchase Due Rule')
@Controller('store/purchase-due-rule')
@UseGuards(PermissionsGuard)
export class PurchaseDueRuleController {
  constructor(
    private readonly due_rule: PurchaseDueRuleService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:settings:read')
  async getStoreRule() {
    return this.response_service.success(await this.due_rule.getStoreRule());
  }

  @Put()
  @Permissions('store:settings:update')
  async saveStoreRule(@Body() dto: SavePurchaseDueRuleDto) {
    return this.response_service.success(
      await this.due_rule.saveStoreRule(dto),
      'Vencimiento de compras guardado',
    );
  }

  @Patch('orders/:id')
  @Permissions('store:orders:purchase_orders:update')
  async setPurchaseRule(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SetPurchaseDueRuleDto,
  ) {
    return this.response_service.success(
      await this.due_rule.setPurchaseRule(id, dto),
      'Vencimiento de la compra actualizado',
    );
  }
}
