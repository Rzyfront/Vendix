import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { UseGuards } from '@nestjs/common';
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ReconciliationService } from './reconciliation.service';
import { StatementReconciliationService } from './statement-reconciliation.service';
import { ReconciliationMatchingService } from './reconciliation-matching.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { CreateReconciliationDto } from './dto/create-reconciliation.dto';
import { GroupMatchDto } from './dto/group-match.dto';
import { ManualMatchDto } from './dto/manual-match.dto';
import { UpdateStatementBalancesDto } from './dto/update-statement-balances.dto';
import {
  AdjustmentChoiceDto,
  ApproveAdjustmentsDto,
  ManualAdjustmentDto,
} from './dto/adjustments.dto';
import {
  CompleteReconciliationDto,
  ReopenReconciliationDto,
} from './dto/close-reconciliation.dto';
import { ReconciliationAdjustmentsService } from './reconciliation-adjustments.service';
import { closingWorkbook } from './reconciliation-report.util';
import { buildReportBuffer } from '../../../../common/reports/report-builder';
import {
  buildReportFilename,
  sendXlsxReport,
} from '../../../../common/reports/report-response.util';

@Controller('store/accounting/bank-reconciliation/reconciliations')
@UseGuards(PermissionsGuard)
export class ReconciliationController {
  constructor(
    private readonly reconciliation_service: ReconciliationService,
    private readonly reconciliation_matching_service: ReconciliationMatchingService,
    private readonly response_service: ResponseService,
    private readonly statement_reconciliation: StatementReconciliationService,
    private readonly adjustments_service: ReconciliationAdjustmentsService,
  ) {}

  @Get()
  @Permissions('store:accounting:bank_reconciliation:read')
  async findAll(
    @Query('bank_account_id') bank_account_id?: string,
    @Query('status') status?: string,
  ) {
    const result = await this.reconciliation_service.findAll({
      bank_account_id: bank_account_id ? +bank_account_id : undefined,
      status,
    });
    return this.response_service.success(result);
  }

  /** QUI-1330: ¿esta tienda usa la conciliación nueva y contra qué compara? */
  @Get('capabilities')
  @Permissions('store:accounting:bank_reconciliation:read')
  async capabilities() {
    return this.response_service.success(
      await this.statement_reconciliation.capabilities(),
    );
  }

  @Get(':id')
  @Permissions('store:accounting:bank_reconciliation:read')
  async findOne(@Param('id') id: string) {
    const result = await this.reconciliation_service.findOne(+id);
    return this.response_service.success(result);
  }

  @Post()
  @Permissions('store:accounting:bank_reconciliation:create')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() create_dto: CreateReconciliationDto) {
    const result = await this.reconciliation_service.create(create_dto);
    return this.response_service.success(
      result,
      'Reconciliation session created successfully',
    );
  }

  @Patch(':id')
  @Permissions('store:accounting:bank_reconciliation:update')
  async updateBalances(
    @Param('id') id: string,
    @Body() dto: UpdateStatementBalancesDto,
  ) {
    const result = await this.reconciliation_service.updateBalances(+id, dto);
    return this.response_service.success(result, 'Balances updated');
  }

  @Post(':id/auto-match')
  @Permissions('store:accounting:bank_reconciliation:update')
  async autoMatch(@Param('id') id: string) {
    const result = await this.reconciliation_matching_service.autoMatch(+id);
    return this.response_service.success(result, 'Auto-matching completed');
  }

  @Post(':id/manual-match')
  @Permissions('store:accounting:bank_reconciliation:update')
  async manualMatch(@Param('id') id: string, @Body() dto: ManualMatchDto) {
    const result = await this.reconciliation_matching_service.manualMatch(
      +id,
      dto,
    );
    return this.response_service.success(result, 'Manual match created');
  }

  @Post(':id/group-match')
  @Permissions('store:accounting:bank_reconciliation:update')
  async groupMatch(@Param('id') id: string, @Body() dto: GroupMatchDto) {
    const matches = await this.reconciliation_matching_service.groupMatch(
      +id,
      dto,
    );
    return this.response_service.success(
      { matched: matches.length },
      'Group match created',
    );
  }

  @Post(':id/unmatch/:match_id')
  @Permissions('store:accounting:bank_reconciliation:update')
  async unmatch(@Param('id') id: string, @Param('match_id') match_id: string) {
    await this.reconciliation_matching_service.unmatch(+id, +match_id);
    return this.response_service.success(null, 'Match removed successfully');
  }

  @Patch(':id/complete')
  @Permissions('store:accounting:bank_reconciliation:update')
  async complete(
    @Param('id') id: string,
    @Body() dto: CompleteReconciliationDto,
  ) {
    const result = await this.reconciliation_service.complete(+id, dto);
    return this.response_service.success(
      result,
      'Reconciliation completed successfully',
    );
  }

  /** QUI-1330 (P11): permiso aparte del de conciliar. */
  @Post(':id/reopen')
  @Permissions('store:accounting:bank_reconciliation:reopen')
  async reopen(@Param('id') id: string, @Body() dto: ReopenReconciliationDto) {
    await this.statement_reconciliation.assertEnabled();
    const result = await this.statement_reconciliation.reopen(+id, dto.reason);
    return this.response_service.success(result, 'Reconciliation reopened');
  }

  /** Informe de cierre en Excel: el último, o el que se pida. */
  @Get(':id/report')
  @Permissions('store:accounting:bank_reconciliation:read')
  async report(
    @Param('id') id: string,
    @Query('closing_id') closing_id: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    await this.statement_reconciliation.assertEnabled();
    const { closing, timezone } = await this.statement_reconciliation.closing(
      +id,
      closing_id ? +closing_id : undefined,
    );
    const buffer = await buildReportBuffer(
      closingWorkbook(closing.report, closing, timezone),
    );
    sendXlsxReport(
      res,
      buffer,
      buildReportFilename(
        `conciliacion_${closing.report.account_name}_${closing.report.period_end}`,
        { tz: timezone },
      ),
    );
  }

  /** Causas de lo que no cruza y ajustes propuestos y aprobados. */
  @Get(':id/adjustments')
  @Permissions('store:accounting:bank_reconciliation:read')
  async adjustments(@Param('id') id: string) {
    await this.statement_reconciliation.assertEnabled();
    return this.response_service.success(
      await this.adjustments_service.overview(+id),
    );
  }

  /** T37.7: aprobar, registrar o descartar es del dueño o del contador. */
  @Post(':id/adjustments/approve')
  @Permissions('store:accounting:bank_reconciliation:approve_adjustments')
  async approveAdjustments(
    @Param('id') id: string,
    @Body() dto: ApproveAdjustmentsDto,
  ) {
    await this.statement_reconciliation.assertEnabled();
    const result = await this.adjustments_service.approve(+id, dto.items);
    return this.response_service.success(result, 'Adjustments approved');
  }

  @Post(':id/adjustments/manual')
  @Permissions('store:accounting:bank_reconciliation:approve_adjustments')
  async manualAdjustment(
    @Param('id') id: string,
    @Body() dto: ManualAdjustmentDto,
  ) {
    await this.statement_reconciliation.assertEnabled();
    const result = await this.adjustments_service.createManual(+id, dto);
    return this.response_service.success(result, 'Adjustment created');
  }

  @Post(':id/adjustments/discard')
  @Permissions('store:accounting:bank_reconciliation:approve_adjustments')
  async discardAdjustment(
    @Param('id') id: string,
    @Body() dto: AdjustmentChoiceDto,
  ) {
    await this.statement_reconciliation.assertEnabled();
    await this.adjustments_service.discard(+id, dto);
    return this.response_service.success(null, 'Adjustment discarded');
  }

  /** La IA mira solo lo que las reglas no reconocen, cuando la piden. */
  @Post(':id/explain')
  @Permissions('store:accounting:bank_reconciliation:update')
  async explain(@Param('id') id: string) {
    await this.statement_reconciliation.assertEnabled();
    return this.response_service.success(
      await this.adjustments_service.explain(+id),
    );
  }

  @Delete(':id')
  @Permissions('store:accounting:bank_reconciliation:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string) {
    await this.reconciliation_service.remove(+id);
    return this.response_service.success(
      null,
      'Reconciliation deleted successfully',
    );
  }
}
