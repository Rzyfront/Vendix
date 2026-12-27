import { Body, Controller, Get, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { DecideUndeliveredReturnDto, UndeliveredReturnsQueryDto } from './dto';
import { UndeliveredReturnsService } from './undelivered-returns.service';

/**
 * QUI-1383 — lo que volvió de una entrega parcial de una orden ya facturada. La
 * nota crédito se crea con `POST store/invoicing/credit-notes` y la reposición
 * con `POST store/dispatch-notes/:id/replacement`: aquí solo se ve y se decide.
 */
@Controller('store/undelivered-returns')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('orders_dispatch_routes')
export class UndeliveredReturnsController {
  constructor(
    private readonly undeliveredReturns: UndeliveredReturnsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:dispatch_routes:read', 'store:dispatch_notes:read', 'invoicing:read')
  async list(@Query() query: UndeliveredReturnsQueryDto) {
    return this.responseService.success(
      await this.undeliveredReturns.list(query),
      'Devoluciones por resolver obtenidas',
    );
  }

  @Post(':id/decision')
  @Permissions('store:dispatch_notes:create')
  async decide(@Param('id', ParseIntPipe) id: number, @Body() dto: DecideUndeliveredReturnDto) {
    await this.undeliveredReturns.decide(id, dto.decision);
    return this.responseService.success(null, 'Decisión guardada');
  }
}
