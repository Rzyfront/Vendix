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
  UseGuards,
} from '@nestjs/common';
import { PayrollRunsService } from './payroll-runs.service';
import { PayrollFlowService } from './payroll-flow.service';
import { PayrollBankExportService } from '../bank-export/payroll-bank-export.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import {
  ProcessReadinessGuard,
  RequireProcessReady,
} from '../../../../common/guards/process-readiness.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../../common/responses/response.service';
import { CreatePayrollRunDto } from './dto/create-payroll-run.dto';
import { UpdatePayrollRunDto } from './dto/update-payroll-run.dto';
import { QueryPayrollRunDto } from './dto/query-payroll-run.dto';
import { RevertPayrollApprovalDto } from './dto/revert-payroll-approval.dto';
import { RegularizePayrollWithholdingsDto } from './dto/regularize-payroll-withholdings.dto';
import { ExportAchDto } from '../bank-export/dto/export-ach.dto';

/**
 * FQ1 · TQ1.2 (N-04): cada handler exige su permiso del seed
 * (`store:payroll:runs:read|create|manage`). Antes no había guarda y
 * cualquier usuario autenticado de la tienda listaba, aprobaba o pagaba.
 */
@Controller('store/payroll/runs')
@UseGuards(PermissionsGuard, ProcessReadinessGuard)
export class PayrollRunsController {
  constructor(
    private readonly payroll_runs_service: PayrollRunsService,
    private readonly payroll_flow_service: PayrollFlowService,
    private readonly bank_export_service: PayrollBankExportService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:payroll:runs:read')
  async findAll(@Query() query_dto: QueryPayrollRunDto) {
    const result = await this.payroll_runs_service.findAll(query_dto);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  // --- Static Routes (MUST be before :id) ---

  @Get('stats')
  @Permissions('store:payroll:runs:read')
  async getStats() {
    const result = await this.payroll_runs_service.getStats();
    // N-18: the average salary is the latest period's, not the accumulated net.
    const period =
      await this.payroll_flow_service.getLatestPeriodAverageSalary();
    return this.response_service.success({
      ...result,
      avg_salary: period.avg_salary,
      avg_salary_period_start: period.period_start,
      avg_salary_period_end: period.period_end,
    });
  }

  @Get('bank-export/banks')
  @Permissions('store:payroll:runs:read')
  async getAvailableBanks() {
    const result = this.bank_export_service.getAvailableBanks();
    return this.response_service.success(result);
  }

  // --- Parameter Routes ---

  @Get(':id')
  @Permissions('store:payroll:runs:read')
  async findOne(@Param('id') id: string) {
    const run = await this.payroll_runs_service.findOne(+id);
    // DT-41 · FQ3 r1 P1-2: the screen follows the backend transmission rule.
    const result = await this.payroll_flow_service.withTransmission(run);
    return this.response_service.success(result);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('store:payroll:runs:create')
  async create(@Body() create_dto: CreatePayrollRunDto) {
    const result = await this.payroll_runs_service.create(create_dto);
    return this.response_service.success(
      result,
      'Payroll run created successfully',
    );
  }

  @Patch(':id')
  @Permissions('store:payroll:runs:manage')
  async update(
    @Param('id') id: string,
    @Body() update_dto: UpdatePayrollRunDto,
  ) {
    const result = await this.payroll_runs_service.update(+id, update_dto);
    return this.response_service.success(
      result,
      'Payroll run updated successfully',
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('store:payroll:runs:manage')
  async remove(@Param('id') id: string) {
    await this.payroll_runs_service.remove(+id);
    return this.response_service.success(
      null,
      'Payroll run deleted successfully',
    );
  }

  /** Notice shown before «Calcular» when the year has no legal figures. */
  @Get(':id/legal-values-notice')
  @Permissions('store:payroll:runs:read')
  async getLegalValuesNotice(@Param('id') id: string) {
    const result = await this.payroll_flow_service.getLegalValuesNotice(+id);
    return this.response_service.success(result);
  }

  @Post(':id/calculate')
  @RequireProcessReady('payroll_settlement')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:payroll:runs:manage')
  async calculate(@Param('id') id: string) {
    const result = await this.payroll_flow_service.calculate(+id);
    return this.response_service.success(
      result,
      'Payroll calculated successfully',
    );
  }

  @Patch(':id/approve')
  @RequireProcessReady('payroll_settlement')
  @Permissions('store:payroll:runs:manage')
  async approve(@Param('id') id: string) {
    const result = await this.payroll_flow_service.approve(+id);
    return this.response_service.success(
      result,
      'Payroll approved successfully',
    );
  }

  /** FQ3 r2 · P2-2: undo an approval made by mistake (unpaid, untransmitted). */
  @Patch(':id/revert-approval')
  @Permissions('store:payroll:runs:manage')
  async revertApproval(
    @Param('id') id: string,
    @Body() dto: RevertPayrollApprovalDto,
  ) {
    const result = await this.payroll_flow_service.revertApproval(
      +id,
      dto?.reason,
    );
    return this.response_service.success(
      result,
      'Payroll approval reverted successfully',
    );
  }

  /**
   * QUI-1125 · DT-88: the accountant books, once, the withholding of a run
   * approved before withholding tracking, so it can be paid.
   */
  @Patch(':id/regularize-withholdings')
  @Permissions('store:payroll:runs:manage')
  async regularizeWithholdings(
    @Param('id') id: string,
    @Body() dto: RegularizePayrollWithholdingsDto,
  ) {
    const result = await this.payroll_flow_service.regularizeWithholdings(
      +id,
      dto?.note,
    );
    return this.response_service.success(
      result,
      'Payroll withholdings regularized successfully',
    );
  }

  @Patch(':id/send')
  @Permissions('store:payroll:runs:manage')
  async send(@Param('id') id: string) {
    const result = await this.payroll_flow_service.send(+id);
    return this.response_service.success(
      result,
      'Payroll sent to provider successfully',
    );
  }

  @Patch(':id/pay')
  @Permissions('store:payroll:runs:manage')
  async pay(@Param('id') id: string) {
    const result = await this.payroll_flow_service.pay(+id);
    return this.response_service.success(
      result,
      'Payroll marked as paid successfully',
    );
  }

  @Patch(':id/cancel')
  @Permissions('store:payroll:runs:manage')
  async cancel(@Param('id') id: string) {
    const result = await this.payroll_flow_service.cancel(+id);
    return this.response_service.success(
      result,
      'Payroll cancelled successfully',
    );
  }

  @Post(':id/send-dian')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:payroll:runs:manage')
  async sendToDian(@Param('id') id: string) {
    const result = await this.payroll_flow_service.sendToDian(+id);
    return this.response_service.success(result, 'Payroll sent to DIAN');
  }

  @Get(':id/dian-status')
  @Permissions('store:payroll:runs:read')
  async getDianStatus(@Param('id') id: string) {
    const result = await this.payroll_flow_service.getDianStatus(+id);
    return this.response_service.success(result);
  }

  @Get(':id/validate-bank-data')
  @Permissions('store:payroll:runs:read')
  async validateBankData(@Param('id') id: string) {
    const result = await this.bank_export_service.validateEmployeeBankData(+id);
    return this.response_service.success(result);
  }

  @Post(':id/items/:itemId/send-adjustment')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:payroll:runs:manage')
  async sendAdjustment(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body()
    body: {
      predecessor_cune: string;
      predecessor_document_number: string;
      predecessor_generation_date: string;
      adjustment_type?: '1' | '2';
    },
  ) {
    const result = await this.payroll_flow_service.sendAdjustment(
      +id,
      +itemId,
      {
        cune: body.predecessor_cune,
        document_number: body.predecessor_document_number,
        generation_date: body.predecessor_generation_date,
        adjustment_type: body.adjustment_type || '1',
      },
    );
    return this.response_service.success(
      result,
      'Adjustment note sent to DIAN',
    );
  }

  @Post(':id/export-ach')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:payroll:runs:manage')
  async exportAch(@Param('id') id: string, @Body() dto: ExportAchDto) {
    const result = await this.bank_export_service.exportBatch(
      +id,
      dto.bank,
      dto.source_account,
      dto.source_account_type,
    );
    return this.response_service.success(
      result,
      'ACH file generated successfully',
    );
  }
}
