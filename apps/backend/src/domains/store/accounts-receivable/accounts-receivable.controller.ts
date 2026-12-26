import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { UseGuards } from '@nestjs/common';
import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  ParseIntPipe,
  Query,
  Req,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AccountsReceivableService } from './accounts-receivable.service';
import { ArAgingService } from './services/ar-aging.service';
import { ArCollectionService } from './services/ar-collection.service';
import { PaymentAgreementService } from './services/payment-agreement.service';
import { ArCollectionActivityService } from './services/ar-collection-activity.service';
import { CreditSurplusService } from './services/credit-surplus.service';
import { ResponseService } from '../../../common/responses/response.service';
import { ArQueryDto } from './dto/ar-query.dto';
import { RegisterArPaymentDto } from './dto/register-ar-payment.dto';
import { CreatePaymentAgreementDto } from './dto/create-payment-agreement.dto';
import { CreateCollectionActivityDto } from './dto/create-collection-activity.dto';
import { ApplySurplusDto, ReturnSurplusDto } from './dto/resolve-surplus.dto';

@ApiTags('Accounts Receivable')
@Controller('store/accounts-receivable')
@UseGuards(PermissionsGuard)
export class AccountsReceivableController {
  constructor(
    private readonly ar_service: AccountsReceivableService,
    private readonly aging_service: ArAgingService,
    private readonly collection_service: ArCollectionService,
    private readonly agreement_service: PaymentAgreementService,
    private readonly activity_service: ArCollectionActivityService,
    private readonly surplus_service: CreditSurplusService,
    private readonly response_service: ResponseService,
  ) {}

  // ─── LIST ──────────────────────────────────────────────────
  @Get()
  @Permissions('store:accounts_receivable:read')
  async findAll(@Query() query: ArQueryDto) {
    const result = await this.ar_service.findAll(query);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  // --- Static Routes (MUST be before :id) ---

  // ─── AGING REPORT ──────────────────────────────────────────
  @Get('aging')
  @Permissions('store:accounts_receivable:read')
  async getAgingReport() {
    const result = await this.aging_service.getAgingReport();
    return this.response_service.success(
      result,
      'Reporte de antigüedad obtenido',
    );
  }

  // ─── DASHBOARD ─────────────────────────────────────────────
  @Get('dashboard')
  @Permissions('store:accounts_receivable:read')
  async getDashboard() {
    const result = await this.ar_service.getDashboard();
    return this.response_service.success(
      result,
      'Dashboard de cartera obtenido',
    );
  }

  // ─── COLLECTION: UPCOMING DUE ─────────────────────────────
  @Get('upcoming')
  @Permissions('store:accounts_receivable:read')
  async getUpcomingDue(@Query('days') days?: string) {
    const result = await this.collection_service.getUpcomingDue(
      days ? parseInt(days, 10) : 7,
    );
    return this.response_service.success(
      result,
      'Próximos vencimientos obtenidos',
    );
  }

  // ─── COLLECTION: OVERDUE BY CUSTOMER ──────────────────────
  @Get('overdue-by-customer')
  @Permissions('store:accounts_receivable:read')
  async getOverdueByCustomer() {
    const result = await this.collection_service.getOverdueByCustomer();
    return this.response_service.success(
      result,
      'Deuda vencida por cliente obtenida',
    );
  }

  // ─── ONLINE PAYMENT SURPLUS (QUI-1360) ─────────────────────
  @Get('surplus/:paymentId')
  @Permissions('store:orders:order_flow:read')
  async getSurplus(@Param('paymentId', ParseIntPipe) payment_id: number) {
    return this.response_service.success(await this.surplus_service.getOptions(payment_id));
  }

  /** Same permission as any other refund of the order. */
  @Post('surplus/:paymentId/return')
  @Permissions('store:orders:order_flow:create')
  async returnSurplus(
    @Param('paymentId', ParseIntPipe) payment_id: number,
    @Body() dto: ReturnSurplusDto,
    @Req() req: any,
  ) {
    const result = await this.surplus_service.returnToCustomer(payment_id, dto, req.user.id);
    return this.response_service.success(result, 'Sobrante devuelto al cliente');
  }

  /** Same permission as registering an abono in Cuentas por cobrar. */
  @Post('surplus/:paymentId/apply')
  @Permissions('store:accounts_receivable:payment')
  async applySurplus(
    @Param('paymentId', ParseIntPipe) payment_id: number,
    @Body() dto: ApplySurplusDto,
    @Req() req: any,
  ) {
    const result = await this.surplus_service.applyToReceivable(payment_id, dto, req.user.id);
    return this.response_service.success(result, 'Sobrante aplicado a la venta');
  }

  // --- Parameter Routes (MUST be last) ---

  // ─── DETAIL ────────────────────────────────────────────────
  @Get(':id')
  @Permissions('store:accounts_receivable:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.ar_service.findOne(id);
    return this.response_service.success(result);
  }

  // ─── COLLECTION ACTIVITIES (QUI-1113) ──────────────────────
  @Get(':id/collection-activities')
  @Permissions('store:accounts_receivable:read')
  async listCollectionActivities(@Param('id', ParseIntPipe) id: number) {
    const result = await this.activity_service.list(id);
    return this.response_service.success(result);
  }

  @Post(':id/collection-activities')
  @Permissions('store:accounts_receivable:collection')
  async createCollectionActivity(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateCollectionActivityDto,
    @Req() req: any,
  ) {
    const result = await this.activity_service.create(id, dto, req.user.id);
    return this.response_service.success(result, 'Gestión de cobro registrada');
  }

  // ─── REGISTER PAYMENT ──────────────────────────────────────
  @Post(':id/payment')
  @Permissions('store:accounts_receivable:payment')
  async registerPayment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RegisterArPaymentDto,
    @Req() req: any,
  ) {
    const result = await this.ar_service.registerPayment(id, dto, req.user.id);
    return this.response_service.success(
      result,
      'Pago registrado exitosamente',
    );
  }

  // ─── CREATE PAYMENT AGREEMENT ──────────────────────────────
  @Post(':id/agreement')
  @Permissions('store:accounts_receivable:agreement')
  async createAgreement(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreatePaymentAgreementDto,
    @Req() req: any,
  ) {
    const result = await this.agreement_service.create(id, dto, req.user.id);
    return this.response_service.success(
      result,
      'Acuerdo de pago creado exitosamente',
    );
  }

  // ─── WRITE OFF ─────────────────────────────────────────────
  @Post(':id/write-off')
  @Permissions('store:accounts_receivable:write_off')
  async writeOff(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    const result = await this.ar_service.writeOff(id, req.user.id);
    return this.response_service.success(
      result,
      'Cuenta castigada exitosamente',
    );
  }
}
