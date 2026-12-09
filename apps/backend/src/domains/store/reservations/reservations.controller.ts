import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  Res,
  UseGuards,
  ParseIntPipe,
  BadRequestException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { Response } from 'express';
import { ReservationsService } from './reservations.service';
import { ReservationsExportService } from './reservations-export.service';
import { AvailabilityService } from './availability.service';
import { ReservationDepositsService } from './reservation-deposits.service';
import { RentalPrepayService } from './rental-prepay/rental-prepay.service';
import { AddBookingChargeDto, BookingChargesService } from './booking-charges.service';
import {
  BookingQueryDto,
  AvailabilityQueryDto,
  CreateBookingDto,
  ExportBookingsQueryDto,
  RescheduleBookingDto,
  PanelRescheduleBookingDto,
  CalendarQueryDto,
  SendConfirmationDto,
  CreateRescheduleRequestDto,
  ApproveRescheduleRequestDto,
  RejectRescheduleRequestDto,
  CancelBookingDto,
  DepositDecisionDto,
  RegisterPrepayPaymentDto,
  RegisterBookingDepositDto,
  StartBookingDto,
  AssignBookingProviderDto,
  FreeProvidersQueryDto,
  ProviderConflictsQueryDto,
} from './dto';
import { buildReportBuffer } from '@common/reports/report-builder';
import {
  sendXlsxReport,
  buildReportFilename,
} from '@common/reports/report-response.util';
import {
  resolveStoreTimezone,
  DEFAULT_STORE_TIMEZONE,
} from '@common/utils/store-timezone.util';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { BookingArrivalIndustryGuard } from './booking-arrival-industry.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { Public } from '@common/decorators/public.decorator';
import { ResponseService } from '@common/responses/response.service';
import { RequestContextService } from '@common/context/request-context.service';
import { BookingConfirmationService } from './booking-confirmation.service';
import { AppointmentQueueService } from './appointment-queue/appointment-queue.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';

@Controller('store/reservations')
@UseGuards(PermissionsGuard)
export class ReservationsController {
  constructor(
    private readonly reservationsService: ReservationsService,
    private readonly reservationsExportService: ReservationsExportService,
    private readonly availabilityService: AvailabilityService,
    private readonly bookingConfirmationService: BookingConfirmationService,
    private readonly appointmentQueueService: AppointmentQueueService,
    private readonly responseService: ResponseService,
    private readonly prisma: StorePrismaService,
    private readonly reservationDeposits: ReservationDepositsService,
    private readonly rentalPrepay: RentalPrepayService,
    // QUI-1063 — extras of a booking onto its order.
    @Optional() private readonly bookingCharges?: BookingChargesService,
  ) {}

  @Get()
  @Permissions('store:reservations:read')
  async findAll(@Query() query: BookingQueryDto) {
    const result = await this.reservationsService.findAll(query);
    return this.responseService.success(
      result,
      'Reservas obtenidas exitosamente',
    );
  }

  @Get('stats')
  @Permissions('store:reservations:read')
  async getStats() {
    const result = await this.reservationsService.getStats();
    return this.responseService.success(
      result,
      'Estadisticas de reservas obtenidas exitosamente',
    );
  }

  @Get('today')
  @Permissions('store:reservations:read')
  async getToday() {
    const result = await this.reservationsService.getToday();
    return this.responseService.success(
      result,
      'Reservas de hoy obtenidas exitosamente',
    );
  }

  @Get('calendar')
  @Permissions('store:reservations:read')
  async getCalendar(@Query() query: CalendarQueryDto) {
    const result = await this.reservationsService.getCalendar(query);
    return this.responseService.success(
      result,
      'Calendario de reservas obtenido exitosamente',
    );
  }

  /**
   * QUI-975 — download the reservations report as XLSX. Declared before
   * `@Get(':id')` so `export` is never parsed as an id.
   */
  @Get('export')
  @Permissions('store:reservations:read')
  async exportBookings(
    @Query() query: ExportBookingsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const storeId = RequestContextService.getStoreId();
    const tz = storeId
      ? await resolveStoreTimezone(this.prisma, storeId)
      : DEFAULT_STORE_TIMEZONE;
    const { rows } = await this.reservationsExportService.getExportRows(query);
    if (rows.length === 0) {
      throw new NotFoundException(
        'No hay reservas para exportar en este rango',
      );
    }
    const sheet = this.reservationsExportService.toSheet(rows, tz);
    const buffer = await buildReportBuffer({ sheets: [sheet] });
    sendXlsxReport(res, buffer, buildReportFilename('reservas', { tz }));
  }

  @Get('availability/:productId')
  @Permissions('store:reservations:read')
  async getAvailability(
    @Param('productId', ParseIntPipe) productId: number,
    @Query() query: AvailabilityQueryDto,
  ) {
    const result = await this.availabilityService.getAvailableSlots(
      productId,
      query.date_from,
      query.date_to,
      {
        provider_id: query.provider_id,
        product_variant_id: query.product_variant_id,
        station_id: query.station_id,
        include_booked: query.include_booked,
        exclude_booking_id: query.exclude_booking_id,
      },
    );
    return this.responseService.success(
      result,
      'Disponibilidad obtenida exitosamente',
    );
  }

  /**
   * QUI-1157 — professionals free at the exact time tapped on the calendar,
   * with the rule the booking is saved with, so the quick booking only offers
   * them. `checked: false` = saving does not check the agenda for this service.
   */
  @Get('availability/:productId/free-providers')
  @Permissions('store:reservations:read')
  async getFreeProviders(
    @Param('productId', ParseIntPipe) productId: number,
    @Query() query: FreeProvidersQueryDto,
  ) {
    const result = await this.reservationsService.getFreeProvidersForBooking(
      productId,
      query.date,
      query.start_time,
      query.end_time,
      query.product_variant_id,
    );
    return this.responseService.success(result, 'Profesionales libres obtenidos');
  }

  /**
   * QUI-1123 pulido — appointments of the chosen professional that a booking
   * saved without checking the agenda would overlap (read only; the screen warns).
   */
  @Get('availability/:productId/provider-conflicts')
  @Permissions('store:reservations:read')
  async getProviderConflicts(
    @Param('productId', ParseIntPipe) productId: number,
    @Query() query: ProviderConflictsQueryDto,
  ) {
    const result = await this.reservationsService.getProviderConflictsForBooking(
      productId,
      query.provider_id,
      query.date,
      query.start_time,
      query.end_time,
      query.product_variant_id,
    );
    return this.responseService.success(result, 'Citas del profesional en ese horario');
  }

  /**
   * Returns dates within a range where the given provider has active
   * schedule blocks, plus the count of existing bookings per date.
   * Used by the reschedule modal to show only available days.
   * QUI-1100: optional `exclude_booking_id` (the booking being rescheduled)
   * does not occupy its own time in the free-slot count.
   */
  @Get('provider-dates/:providerId')
  @Permissions('store:reservations:read')
  async getProviderDates(
    @Param('providerId', ParseIntPipe) providerId: number,
    @Query('date_from') dateFrom: string,
    @Query('date_to') dateTo: string,
    @Query('product_id') productId?: string,
    @Query('exclude_booking_id') excludeBookingId?: string,
  ) {
    const excluded = excludeBookingId ? Number(excludeBookingId) : NaN;
    const result = await this.availabilityService.getProviderDatesWithBookings(
      providerId,
      dateFrom,
      dateTo,
      productId ? parseInt(productId, 10) : undefined,
      Number.isInteger(excluded) && excluded > 0 ? excluded : undefined,
    );
    return this.responseService.success(
      result,
      'Fechas del proveedor obtenidas exitosamente',
    );
  }

  @Public()
  @Get('confirm/:token')
  async confirmByToken(@Param('token') token: string) {
    const result = await this.bookingConfirmationService.processToken(token);
    return this.responseService.success(result);
  }

  // ─────────────────────────────────────────────────────────────────────
  // Reschedule approval flow (appointment redesign phase 2)
  // ─────────────────────────────────────────────────────────────────────
  // IMPORTANT: estos endpoints estáticos (`reschedule-requests`, etc.)
  // deben declararse ANTES de los `@Get(':id')` parametrizados para que
  // NestJS los matchee primero — si no, `:id = 'reschedule-requests'` se
  // intenta parsear como int y falla con 400 "numeric string is expected".
  // Enpoints para cuando la tienda tiene
  // `settings.reservations.allow_direct_reschedule = false`. La solicitud
  // del cliente (o del admin en su nombre) queda como fila PENDING en
  // `booking_reschedule_requests` hasta que un admin apruebe o rechace.

  /**
   * Lista las solicitudes de reagenda del store. Opcional: filtra por
   * `status` (pending / approved / rejected / cancelled). Sin filtro
   * devuelve todos los status (para la tabla con filtros del frontend).
   */
  @Get('reschedule-requests')
  @Permissions('store:reservations:read')
  async listRescheduleRequests(
    @Query('status') status?: string,
  ) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new BadRequestException(
        'No se pudo determinar la tienda del contexto de la solicitud',
      );
    }
    const where: any = { store_id: storeId };
    if (status && status !== 'all') {
      where.status = status;
    }
    const rows = await this.prisma.booking_reschedule_requests.findMany({
      where,
      orderBy: { requested_at: 'desc' },
      take: 200,
      include: {
        booking: {
          select: {
            id: true,
            booking_number: true,
            date: true,
            start_time: true,
            end_time: true,
            customer: {
              select: { id: true, first_name: true, last_name: true, email: true, phone: true },
            },
            product: { select: { id: true, name: true } },
            provider: { select: { id: true, display_name: true } },
          },
        },
        requested_by_user: { select: { id: true, first_name: true, last_name: true } },
        decided_by_user: { select: { id: true, first_name: true, last_name: true } },
      },
    });
    return this.responseService.success(rows, 'Solicitudes de reagendamiento obtenidas');
  }

  /**
   * Stats cards para el header de la página /reschedule-requests:
   * cuenta por status + métricas de tiempo de respuesta.
   */
  @Get('reschedule-requests/stats')
  @Permissions('store:reservations:read')
  async getRescheduleRequestsStats() {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new BadRequestException(
        'No se pudo determinar la tienda del contexto de la solicitud',
      );
    }
    // Range presets — keep the contract stable so the frontend can
    // add custom date pickers later without backend changes.
    // "Hoy" = last 24 hours rolling window (not calendar day) so the
    // card stays meaningful late in the day when the calendar-day
    // count would already be at 0.
    const now = new Date();
    const last24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const last7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const startOfWeek = new Date(now);
    startOfWeek.setDate(now.getDate() - now.getDay()); // Sun-based
    startOfWeek.setHours(0, 0, 0, 0);

    const baseWhere = { store_id: storeId };

    const [counts, approved24h, rejected24h, approvedThisWeek, decidedWithTime, pendingOld] =
      await Promise.all([
        // 1) Counts by status — for the 4 KPI cards.
        this.prisma.booking_reschedule_requests.groupBy({
          by: ['status'],
          where: baseWhere,
          _count: { _all: true },
        }),
        // 2) Approved in the last 24h
        this.prisma.booking_reschedule_requests.count({
          where: {
            ...baseWhere,
            status: 'approved',
            decided_at: { gte: last24h },
          },
        }),
        // 3) Rejected in the last 24h
        this.prisma.booking_reschedule_requests.count({
          where: {
            ...baseWhere,
            status: 'rejected',
            decided_at: { gte: last24h },
          },
        }),
        // 4) Approved this week (Sunday → today)
        this.prisma.booking_reschedule_requests.count({
          where: {
            ...baseWhere,
            status: 'approved',
            decided_at: { gte: startOfWeek },
          },
        }),
        // 5) Avg response time (ms) — only for decided requests in
        // the last 7 days, so the metric doesn't get diluted by ancient
        // requests before the feature shipped.
        this.prisma.booking_reschedule_requests.findMany({
          where: {
            ...baseWhere,
            status: { in: ['approved', 'rejected'] },
            decided_at: { gte: last7d },
          },
          select: { requested_at: true, decided_at: true },
        }),
        // 6) Pending requests older than 1 hour — the "needs attention"
        // KPI. Anything older than that is a backlog.
        this.prisma.booking_reschedule_requests.count({
          where: {
            ...baseWhere,
            status: 'pending',
            requested_at: { lt: new Date(Date.now() - 60 * 60 * 1000) },
          },
        }),
      ]);

    // Average response time in hours
    let avgResponseMinutes: number | null = null;
    if (decidedWithTime.length > 0) {
      const totalMs = decidedWithTime.reduce((acc, r) => {
        const reqTime = new Date(r.requested_at).getTime();
        const decTime = new Date(r.decided_at!).getTime();
        return acc + (decTime - reqTime);
      }, 0);
      avgResponseMinutes = Math.round(totalMs / decidedWithTime.length / 60000);
    }

    const byStatus: Record<string, number> = {};
    for (const row of counts) {
      byStatus[row.status] = row._count._all;
    }

    return this.responseService.success(
      {
        by_status: {
          pending: byStatus['pending'] ?? 0,
          approved: byStatus['approved'] ?? 0,
          rejected: byStatus['rejected'] ?? 0,
          cancelled: byStatus['cancelled'] ?? 0,
          total: counts.reduce((acc, r) => acc + r._count._all, 0),
        },
        approved_last_24h: approved24h,
        rejected_last_24h: rejected24h,
        approved_this_week: approvedThisWeek,
        avg_response_minutes: avgResponseMinutes,
        pending_over_1h: pendingOld,
      },
      'Estadísticas de solicitudes de reagenda',
    );
  }

  /**
   * Aprueba una solicitud pendiente — mueve la reserva al slot solicitado.
   */
  @Patch('reschedule-requests/:reqId/approve')
  @Permissions('store:reservations:update')
  async approveRescheduleRequest(
    @Param('reqId', ParseIntPipe) reqId: number,
    @Body() dto: ApproveRescheduleRequestDto,
  ) {
    const userId = RequestContextService.getUserId();
    if (!userId) {
      throw new BadRequestException(
        'No se pudo determinar el usuario del contexto de la solicitud',
      );
    }
    const updated = await this.reservationsService.approveRescheduleRequest(reqId, {
      decidedByUserId: userId,
      decisionReason: dto.decision_reason,
    });
    return this.responseService.success(updated, 'Solicitud aprobada y reserva reprogramada');
  }

  /**
   * Rechaza una solicitud pendiente — la reserva queda en su slot original.
   */
  @Patch('reschedule-requests/:reqId/reject')
  @Permissions('store:reservations:update')
  async rejectRescheduleRequest(
    @Param('reqId', ParseIntPipe) reqId: number,
    @Body() dto: RejectRescheduleRequestDto,
  ) {
    const userId = RequestContextService.getUserId();
    if (!userId) {
      throw new BadRequestException(
        'No se pudo determinar el usuario del contexto de la solicitud',
      );
    }
    const result = await this.reservationsService.rejectRescheduleRequest(reqId, {
      decidedByUserId: userId,
      decisionReason: dto.decision_reason,
    });
    return this.responseService.success(result, 'Solicitud rechazada');
  }

  /**
   * Cancela una solicitud pendiente (admin o cliente la retira).
   */
  @Delete('reschedule-requests/:reqId')
  @Permissions('store:reservations:update')
  async cancelRescheduleRequest(
    @Param('reqId', ParseIntPipe) reqId: number,
  ) {
    const userId = RequestContextService.getUserId();
    const result = await this.reservationsService.cancelRescheduleRequest(reqId, {
      cancelledByUserId: userId ?? undefined,
    });
    return this.responseService.success(result, 'Solicitud cancelada');
  }

  /**
   * Crea una solicitud de reagendamiento pendiente en nombre del cliente.
   * Usado por el admin/POS cuando quieren reagendar con aprobación.
   */
  @Post(':id/reschedule-requests')
  @Permissions('store:reservations:update')
  async createRescheduleRequest(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateRescheduleRequestDto,
  ) {
    const booking = await this.reservationsService.findOne(id);
    const userId = RequestContextService.getUserId();
    const created = await this.reservationsService.requestReschedule(booking, dto, {
      requestedByUserId: userId ?? undefined,
    });
    return this.responseService.created(
      created,
      'Solicitud de reagendamiento creada. Queda pendiente hasta que un admin la apruebe.',
    );
  }

  // Cola de atención: ruta estática, declarada ANTES de `@Get(':id')`. Si va
  // después, NestJS matchea `:id = 'queue'` y ParseIntPipe responde 400.
  /**
   * Día de consulta: `YYYY-MM-DD` o vacío para "hoy en la zona de la tienda"
   * (lo resuelve el service; nunca la fecha UTC del servidor).
   */
  private parseQueueDay(day?: string): string | undefined {
    if (day == null || day.trim() === '') return undefined;
    const value = day.trim();
    // `Date.parse('2026-02-31')` no es NaN: se acepta y la consulta se correría
    // al 3 de marzo. La ida y vuelta confirma que el día existe de verdad.
    const parsed = new Date(`${value}T00:00:00.000Z`);
    const roundTrip = Number.isNaN(parsed.getTime())
      ? ''
      : parsed.toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || roundTrip !== value) {
      throw new BadRequestException('El día debe venir como YYYY-MM-DD');
    }
    return value;
  }

  @Get('queue')
  @Permissions('store:reservations:queue:read')
  async getQueue(@Query('day') day?: string) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new BadRequestException(
        'No se pudo determinar la tienda del contexto de la solicitud',
      );
    }
    const result = await this.appointmentQueueService.computeQueueForStore(
      storeId,
      this.parseQueueDay(day),
    );
    return this.responseService.success(result, 'Cola de reservas obtenida');
  }

  // Tablero de la pestaña Cola: en atención, en sala (check-in) y la programación
  // confirmada que todavía no empieza. Solo lectura, sin mover posiciones.
  @Get('queue/board')
  @Permissions('store:reservations:queue:read')
  async getQueueBoard(@Query('day') day?: string) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new BadRequestException(
        'No se pudo determinar la tienda del contexto de la solicitud',
      );
    }
    const result = await this.appointmentQueueService.dayBoard(
      storeId,
      this.parseQueueDay(day),
    );
    return this.responseService.success(result, 'Tablero de la cola obtenido');
  }

  @Get(':id')
  @Permissions('store:reservations:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationsService.findOneDetail(id);
    return this.responseService.success(
      result,
      'Reserva obtenida exitosamente',
    );
  }

  /**
   * QUI-1063 — "Agregar cargo": a product or service (without inventory)
   * sold during the booking goes on its order now; total and pending
   * balance follow it. Returns the booking detail with its order.
   */
  @Post(':id/charges')
  @Permissions('store:reservations:update')
  async addCharge(@Param('id', ParseIntPipe) id: number, @Body() dto: AddBookingChargeDto) {
    if (!this.bookingCharges) throw new VendixHttpException(ErrorCodes.BOOKING_CHARGE_001);
    await this.bookingCharges.addCharge(id, dto);
    const result = await this.reservationsService.findOneDetail(id);
    return this.responseService.success(result, 'Cargo agregado a la orden de la reserva');
  }

  @Post()
  @Permissions('store:reservations:create')
  async create(@Body() dto: CreateBookingDto) {
    const result = await this.reservationsService.create(dto);
    return this.responseService.created(result, 'Reserva creada exitosamente');
  }

  @Patch(':id/confirm')
  @Permissions('store:reservations:update')
  async confirm(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationsService.confirm(id);
    return this.responseService.success(
      result,
      'Reserva confirmada exitosamente',
    );
  }

  @Patch(':id/start')
  @Permissions('store:reservations:update')
  async start(
    @Param('id', ParseIntPipe) id: number,
    // QUI-1090 (B7): opcional — asigna o cambia el prestador de una reserva libre.
    @Body() dto: StartBookingDto = {},
  ) {
    const result = await this.reservationsService.start(id, dto ?? {});
    return this.responseService.success(
      result,
      'Reserva iniciada exitosamente',
    );
  }

  /**
   * QUI-1090 (S6): asigna, cambia o quita el prestador de una reserva libre
   * sin reagendarla (no mueve la hora ni avisa al cliente).
   */
  @Patch(':id/provider')
  @Permissions('store:reservations:update')
  async assignProvider(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignBookingProviderDto,
  ) {
    const result = await this.reservationsService.assignProvider(id, dto.provider_id ?? null);
    return this.responseService.success(result, 'Prestador de la reserva actualizado');
  }

  @Patch(':id/cancel')
  @Permissions('store:reservations:update')
  async cancel(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto?: CancelBookingDto,
  ) {
    // The body is optional (A1): without it the booking is cancelled as always.
    const result = await this.reservationsService.cancel(id, dto ?? {});
    return this.responseService.success(
      result,
      'Reserva cancelada exitosamente',
    );
  }

  /** Fresh payment link for a booking whose deposit request is still pending (S15). */
  @Post(':id/deposit-link')
  @Permissions('store:reservations:update')
  async depositLink(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationDeposits.rotateLink(id);
    return this.responseService.success(result, 'Enlace de pago generado');
  }

  /** Payment link of the station's "cobro para reservar" (full or partial rental charge, T15). */
  @Post(':id/prepay-link')
  @Permissions('store:reservations:update')
  async prepayLink(@Param('id', ParseIntPipe) id: number) {
    const result = await this.rentalPrepay.openLink(id);
    return this.responseService.success(result, 'Enlace de pago generado');
  }

  /** The "cobro para reservar" collected in person: cash, card or transfer (S2). */
  @Post(':id/prepay-payment')
  @Permissions('store:reservations:update')
  async prepayPayment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RegisterPrepayPaymentDto,
  ) {
    const result = await this.rentalPrepay.registerInPerson(id, dto);
    return this.responseService.success(result, 'Pago registrado');
  }

  /** QUI-1166 «Registrar anticipo»: the consumable deposit received in person after the booking was created. */
  @Post(':id/deposit-payment')
  @Permissions('store:reservations:update')
  async depositPayment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RegisterBookingDepositDto,
  ) {
    const result = await this.reservationDeposits.receiveInPerson(id, dto);
    return this.responseService.success(result, 'Anticipo registrado');
  }

  /** What happens with the deposit of a booking that did not show up (S17). */
  @Post(':id/deposit-decision')
  @Permissions('store:reservations:update')
  async depositDecision(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DepositDecisionDto,
  ) {
    const result = await this.reservationsService.decideDeposit(id, dto);
    return this.responseService.success(result, 'Decisión del anticipo registrada');
  }

  @Patch(':id/complete')
  @Permissions('store:reservations:update')
  async complete(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationsService.complete(id);
    return this.responseService.success(
      result,
      'Reserva completada exitosamente',
    );
  }

  @Patch(':id/no-show')
  @Permissions('store:reservations:update')
  async noShow(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationsService.noShow(id);
    return this.responseService.success(
      result,
      'Reserva marcada como no-show exitosamente',
    );
  }

  // Registrar la llegada (check-in de hotelería o llegada a la cola de
  // servicios) solo aplica a tiendas con `service` u `hospitality`; las demás
  // reciben 403 BOOKING_ARRIVAL_INDUSTRY_001, igual que la agenda.
  @Patch(':id/check-in')
  @Permissions('store:reservations:write')
  @UseGuards(BookingArrivalIndustryGuard)
  async checkIn(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationsService.checkIn(id, 'staff');
    return this.responseService.success(
      result,
      'Check-in registrado correctamente',
    );
  }

  @Patch(':id/mark-arriving')
  @Permissions('store:reservations:update')
  @UseGuards(BookingArrivalIndustryGuard)
  async markArriving(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationsService.markArriving(id);
    return this.responseService.success(
      result,
      'Reserva marcada como en sala (arriving)',
    );
  }

  @Patch(':id/mark-attending')
  @Permissions('store:reservations:update')
  async markAttending(@Param('id', ParseIntPipe) id: number) {
    const result = await this.reservationsService.markAttending(id);
    return this.responseService.success(
      result,
      'Reserva marcada como siendo atendida (attending)',
    );
  }

  @Post(':id/send-confirmation')
  @Permissions('store:reservations:send_confirmation')
  async sendConfirmation(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SendConfirmationDto,
  ) {
    const result = await this.bookingConfirmationService.sendConfirmationRequest(
      id,
      dto.source,
    );
    return this.responseService.success(
      result,
      'Solicitud de confirmación enviada al cliente',
    );
  }

  @Patch(':id/reschedule')
  @Permissions('store:reservations:update')
  async reschedule(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PanelRescheduleBookingDto,
  ) {
    // QUI-1090 (r3 P2-2): un servicio por fecha puede llegar sin horas.
    const resolved = await this.reservationsService.resolvePanelRescheduleTimes(id, dto);
    const result = await this.reservationsService.reschedule(id, resolved);
    return this.responseService.success(
      result,
      'Reserva reprogramada exitosamente',
    );
  }

  @Patch(':id')
  @Permissions('store:reservations:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: { notes?: string; internal_notes?: string },
  ) {
    const booking = await this.reservationsService.findOne(id);
    const updated = await this.reservationsService['prisma'].bookings.update({
      where: { id },
      data: {
        ...(dto.notes !== undefined && { notes: dto.notes }),
        ...(dto.internal_notes !== undefined && {
          internal_notes: dto.internal_notes,
        }),
        updated_at: new Date(),
      },
      include: this.reservationsService['BOOKING_INCLUDE'],
    });
    return this.responseService.success(
      updated,
      'Reserva actualizada exitosamente',
    );
  }

  @Patch(':id/assign-table')
  @Permissions('store:reservations:update')
  async assignTable(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { table_id: number },
  ) {
    if (!body?.table_id) {
      throw new BadRequestException('table_id es obligatorio');
    }
    const result = await this.reservationsService.assignTable(
      id,
      body.table_id,
    );
    return this.responseService.success(
      result,
      'Mesa asignada a la reserva',
    );
  }

  @Patch(':id/seat')
  @Permissions('store:reservations:update')
  async seat(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { table_id?: number } = {},
  ) {
    const result = await this.reservationsService.seatBooking(
      id,
      body.table_id,
    );
    return this.responseService.success(
      result,
      'Reserva sentada en la mesa',
    );
  }

  @Delete(':id')
  @Permissions('store:reservations:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.reservationsService.deleteBooking(id);
    return this.responseService.success(null, 'Reserva eliminada exitosamente');
  }
}
