import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { defer, filter, from, interval, map, merge, Observable } from 'rxjs';
import { MessageEvent } from '@nestjs/common';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import {
  AddSessionItemDto,
  AddSessionItemsBulkDto,
  ExtendServiceSessionDto,
  ListActiveServiceSessionsDto,
  OpenServiceSessionDto,
  ProviderAvailabilityQueryDto,
  ServiceIntakePrefillQueryDto,
  ServiceIntakeQueryDto,
  ServiceSessionDepositDto,
  ServiceSessionTransitionDto,
  SettleServiceSessionDto,
  CancelServiceSessionDto,
  DepositQuoteQueryDto,
} from './dto/service-session.dto';
import { ReissueServiceSessionLinkDto } from './dto/reissue-service-session-link.dto';
import { ServiceSessionsService } from './service-sessions.service';

import { ServiceIndustryGuard } from '../../../common/guards/service-industry.guard';

@Controller('store/service-sessions')
@UseGuards(PermissionsGuard, ServiceIndustryGuard)
export class ServiceSessionsController {
  constructor(
    private readonly sessions: ServiceSessionsService,
    private readonly response: ResponseService,
  ) {}

  @Post()
  @Permissions('store:reservations:update')
  async open(@Body() dto: OpenServiceSessionDto) {
    return this.response.created(await this.sessions.open(dto), 'Atención abierta');
  }

  @Get()
  @Permissions('store:reservations:read')
  async listActive(@Query() query: ListActiveServiceSessionsDto) {
    return this.response.success(await this.sessions.listActive(query.cursor));
  }

  // Static routes MUST be declared before the `:id` routes.
  @Get('provider-availability')
  @Permissions('store:reservations:read')
  async providerAvailability(@Query() query: ProviderAvailabilityQueryDto) {
    const end = query.planned_end_at ? new Date(query.planned_end_at) : new Date(Date.now() + 45 * 60_000);
    return this.response.success(await this.sessions.assessProviders(query.station_id, end));
  }

  /** Paquete estaciones: anticipo mínimo para abrir esta estación con este servicio. */
  @Get('deposit-quote')
  @Permissions('store:reservations:read')
  async depositQuote(@Query() query: DepositQuoteQueryDto) {
    return this.response.success(await this.sessions.depositQuote(query));
  }

  @Get('intake-template')
  @Permissions('store:reservations:read')
  async intakeTemplate(@Query() query: ServiceIntakeQueryDto) {
    return this.response.success(await this.sessions.getIntakeTemplate(query.product_id, query.station_id));
  }

  @Get('intake-prefill')
  @Permissions('store:reservations:read')
  async intakePrefill(@Query() query: ServiceIntakePrefillQueryDto) {
    return this.response.success(await this.sessions.getIntakePrefill(query.product_id, query.customer_id, query.station_id));
  }

  @Patch(':id')
  @Permissions('store:reservations:update')
  async transition(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ServiceSessionTransitionDto,
  ) {
    return this.response.updated(await this.sessions.transition(id, dto), 'Atención actualizada');
  }

  @Post(':id/close-pending')
  @Permissions('store:reservations:close_with_balance')
  async closePending(@Param('id', ParseIntPipe) id: number) {
    return this.response.updated(await this.sessions.closePending(id), 'Atención cerrada con saldo por cobrar');
  }

  /** Paquete estaciones (S5): cancelar la atención decidiendo qué pasa con el anticipo. */
  @Post(':id/cancel')
  @Permissions('store:reservations:cancel_session')
  async cancel(@Param('id', ParseIntPipe) id: number, @Body() dto: CancelServiceSessionDto) {
    return this.response.updated(await this.sessions.cancelSession(id, dto), 'Atención cancelada');
  }

  @Patch(':id/extend')
  @Permissions('store:reservations:update')
  async extend(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ExtendServiceSessionDto,
  ) {
    return this.response.updated(await this.sessions.extend(id, new Date(dto.planned_end_at)), 'Atención extendida');
  }

  @Post(':id/prepare-charge')
  @Permissions('store:reservations:update')
  async prepareCharge(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.sessions.prepareCharge(id));
  }

  /** S11: leaves the separate rental order ready for the normal POS payment flow. */
  @Post(':id/rental/prepare-charge')
  @Permissions('store:reservations:update')
  async prepareRentalCharge(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.sessions.prepareRentalCharge(id));
  }

  @Post(':id/access-link/reissue')
  @Permissions('store:reservations:update')
  async reissueAccessLink(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReissueServiceSessionLinkDto,
  ) {
    return this.response.updated(await this.sessions.reissueAccessLink(id, dto), 'Enlace temporal reemitido');
  }

  @Post(':id/deposits')
  @Permissions('store:reservations:update')
  async addDeposit(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ServiceSessionDepositDto,
  ) {
    return this.response.created(await this.sessions.addDeposit(id, dto), 'Anticipo recibido');
  }

  @Get(':id/settlement')
  @Permissions('store:reservations:read')
  async settlement(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.sessions.getSettlement(id));
  }

  @Post(':id/settle')
  @Permissions('store:reservations:update')
  async settle(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SettleServiceSessionDto,
  ) {
    return this.response.success(await this.sessions.settle(id, dto), 'Anticipo liquidado');
  }

  @Get(':id')
  @Permissions('store:reservations:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.sessions.findOne(id));
  }

  @Post(':id/items')
  @Permissions('store:reservations:update')
  async addItem(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AddSessionItemDto,
  ) {
    return this.response.created(await this.sessions.addItem(id, dto), 'Producto o servicio agregado a la cuenta');
  }

  @Post(':id/items/bulk')
  @Permissions('store:reservations:update')
  async addItemsBulk(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AddSessionItemsBulkDto,
  ) {
    return this.response.created(await this.sessions.addItemsBulk(id, dto.items), 'Productos cargados a la cuenta de la estación');
  }

  /** QUI-1192: «Entregar» a line of the attention, same seam as the table session. */
  @Patch(':id/items/:itemId/deliver')
  @Permissions('store:reservations:update')
  async deliverItem(
    @Param('id', ParseIntPipe) id: number,
    @Param('itemId', ParseIntPipe) itemId: number,
  ) {
    return this.response.success(await this.sessions.deliverItem(id, itemId), 'Ítem entregado');
  }

  @Delete(':id/items/:itemId')
  @Permissions('store:reservations:update')
  async removeItem(
    @Param('id', ParseIntPipe) id: number,
    @Param('itemId', ParseIntPipe) itemId: number,
  ) {
    return this.response.success(await this.sessions.removeItem(id, itemId), 'Item eliminado de la cuenta');
  }

  @Sse(':id/stream')
  @Permissions('store:reservations:read')
  stream(@Param('id', ParseIntPipe) id: number, @Req() req: Request): Observable<MessageEvent> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) return from([]);
    const snapshotContext = context;
    const live = this.sessions.streamForStore(context.store_id);
    req.on('close', () => live.unsubscribe());

    const snapshot$ = defer(() => from(RequestContextService.run(snapshotContext, async () => ({
      type: 'snapshot',
      data: await this.sessions.publicProgress(id),
    })))).pipe(map((event) => ({ data: JSON.stringify(event) }) as MessageEvent));
    const live$ = live.observable.pipe(
      filter((event) => event.data?.session_id === id),
      map((event) => ({ data: JSON.stringify(event) }) as MessageEvent),
    );
    const heartbeat$ = interval(30_000).pipe(map(() => ({ data: `: heartbeat ${Date.now()}` }) as MessageEvent));
    return merge(snapshot$, live$, heartbeat$);
  }
}
