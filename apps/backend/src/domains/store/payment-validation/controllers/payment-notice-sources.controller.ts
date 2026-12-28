import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { AssignHeldNoticeDto, CreateNoticeSourceDto, UpdateNoticeSourceDto } from '../dto/notice-sources.dto';
import { PaymentNoticeHoldsService } from '../sources/payment-notice-holds.service';
import { PaymentNoticeSourcesService } from '../sources/payment-notice-sources.service';

/**
 * QUI-1467 — «Correos que avisan» (mismos permisos que configurar el asistente)
 * y los avisos que esperan que una persona diga de qué tienda son.
 */
@Controller('store/payment-center/assistant')
@UseGuards(PermissionsGuard)
export class PaymentNoticeSourcesController {
  constructor(
    private readonly sources: PaymentNoticeSourcesService,
    private readonly holds: PaymentNoticeHoldsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('sources')
  @Permissions('store:payments:view')
  async list() {
    return this.responseService.success(await this.sources.list(), 'Correos que avisan obtenidos');
  }

  @Post('sources')
  @Permissions('store:payments:validate')
  async create(@Body() dto: CreateNoticeSourceDto) {
    return this.responseService.success(await this.sources.create(dto), 'Correo agregado');
  }

  @Patch('sources/:id')
  @Permissions('store:payments:validate')
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateNoticeSourceDto) {
    return this.responseService.success(await this.sources.update(id, dto), 'Correo actualizado');
  }

  @Delete('sources/:id')
  @Permissions('store:payments:validate')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.sources.remove(id);
    return this.responseService.success(null, 'Correo quitado');
  }

  @Get('held-notices')
  @Permissions('store:payments:view')
  async held() {
    return this.responseService.success(await this.holds.list(), 'Avisos por ubicar obtenidos');
  }

  @Get('held-notices/waiting')
  @Permissions('store:payments:view')
  async waiting() {
    return this.responseService.success(await this.holds.waitingForOwner(), 'Avisos que esperan al dueño obtenidos');
  }

  @Post('held-notices/:id/assign')
  @Permissions('store:payments:validate')
  async assign(@Param('id', ParseIntPipe) id: number, @Body() dto: AssignHeldNoticeDto) {
    return this.responseService.success(await this.holds.assign(id, dto.store_id), 'Aviso enviado a la tienda');
  }

  @Post('held-notices/:id/discard')
  @Permissions('store:payments:validate')
  async discardHeld(@Param('id', ParseIntPipe) id: number) {
    await this.holds.discard(id);
    return this.responseService.success(null, 'Aviso descartado');
  }
}
