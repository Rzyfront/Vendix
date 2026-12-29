import { Body, Controller, HttpCode, HttpStatus, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { UndoAddedItemsDto } from './dto/undo-added-items.dto';
import { UndoAddedItemsService } from './services/undo-added-items.service';

/** QUI-1458 — mismo permiso con el que se entrega o se quita una línea. */
@Controller('store/orders/:orderId/flow')
@UseGuards(PermissionsGuard)
export class UndoAddedItemsController {
  constructor(
    private readonly undoAddedItems: UndoAddedItemsService,
    private readonly responseService: ResponseService,
  ) {}

  @Post('items/undo-added')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async undo(@Param('orderId', ParseIntPipe) orderId: number, @Body() dto: UndoAddedItemsDto) {
    const result = await this.undoAddedItems.undo(orderId, dto.order_item_ids);
    return this.responseService.success(result, 'Added items undone successfully');
  }
}
