import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { CreateReturnDecisionDto, DeliverReplacementDto } from './dto/return-decision.dto';
import { ReturnDecisionService } from './services/return-decision.service';

/** QUI-1402 — qué hacemos con esta devolución. Mismos permisos que devolver dinero. */
@Controller('store/orders/:orderId/flow/returns')
@UseGuards(PermissionsGuard)
export class ReturnDecisionsController {
  constructor(
    private readonly returns: ReturnDecisionService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:orders:order_flow:read')
  async options(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.responseService.success(await this.returns.getOptions(orderId));
  }

  @Get('decisions')
  @Permissions('store:orders:order_flow:read')
  async list(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.responseService.success(await this.returns.list(orderId));
  }

  @Post()
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async decide(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: CreateReturnDecisionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.responseService.success(
      await this.returns.decide(orderId, dto, req.user as { id: number }),
      'Devolución registrada',
    );
  }

  @Post(':decisionId/deliver')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async deliver(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('decisionId', ParseIntPipe) decisionId: number,
    @Body() dto: DeliverReplacementDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.responseService.success(
      await this.returns.deliver(orderId, decisionId, dto, req.user as { id: number }),
      'Producto repuesto',
    );
  }

  @Post(':decisionId/cancel')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('decisionId', ParseIntPipe) decisionId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.responseService.success(
      await this.returns.cancel(orderId, decisionId, req.user as { id: number }),
      'La reposición ya no está pendiente',
    );
  }
}
