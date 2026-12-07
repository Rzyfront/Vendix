import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { OrgPayrollService } from './org-payroll.service';
import { CreatePayrollRunDto } from '../../store/payroll/payroll-runs/dto/create-payroll-run.dto';
import { RevertPayrollApprovalDto } from '../../store/payroll/payroll-runs/dto/revert-payroll-approval.dto';
import { RegularizePayrollWithholdingsDto } from '../../store/payroll/payroll-runs/dto/regularize-payroll-withholdings.dto';
import { QueryOrgPayrollRunDto, QueryOrgWithholdingsPendingDto } from './dto/org-payroll.dto';

/**
 * F7b · T7.3 (F7-R12, F7-R14, F7-R15): payroll runs from the organization.
 * Calculating, approving and «Marcar pagada» never ask for the plan (R10);
 * only `send` (DIAN transmission) does, with the plan of each employee's
 * primary store; nothing is sent if one store cannot transmit (P-F7.1 open).
 * Writes on a store also pass its subscription gate (B2, in the service).
 *
 * No `ModuleFlowGuard`: the store payroll controllers do not use it either
 * (the fiscal area never blocks operating payroll, F1 R5); the readiness 422
 * of `ProcessReadinessGuard` is applied by the service.
 */
@Controller('organization/payroll/runs')
@UseGuards(PermissionsGuard)
export class OrgPayrollRunsController {
  constructor(
    private readonly payroll: OrgPayrollService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:payroll:runs:read')
  async findAll(@Query() query: QueryOrgPayrollRunDto) {
    const result = await this.payroll.listRuns(query);
    return this.response.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  /**
   * QUI-1144: runs of every store whose labor withholding must be regularized
   * (approved before the withholding tracking cutoff). Declared before `:id`.
   */
  @Get('withholdings-pending')
  @Permissions('organization:payroll:runs:read')
  async withholdingsPending(@Query() query: QueryOrgWithholdingsPendingDto) {
    return this.response.success(await this.payroll.listWithholdingsPending(query));
  }

  @Get(':id')
  @Permissions('organization:payroll:runs:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.payroll.getRun(id));
  }

  @Get(':id/store-breakdown')
  @Permissions('organization:payroll:runs:read')
  async storeBreakdown(@Param('id', ParseIntPipe) id: number) {
    await this.payroll.getRunHeader(id);
    return this.response.success(await this.payroll.storeBreakdown(id));
  }

  @Get(':id/dian-status')
  @Permissions('organization:payroll:runs:read')
  async dianStatus(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.payroll.getDianStatus(id));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('organization:payroll:runs:create')
  async create(@Body() dto: CreatePayrollRunDto) {
    const result = await this.payroll.createRun(dto);
    return this.response.success(result, 'Nómina creada');
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('organization:payroll:runs:manage')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.payroll.deleteRun(id);
  }

  @Post(':id/calculate')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:runs:manage')
  async calculate(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.calculate(id);
    return this.response.success(result, 'Nómina calculada');
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:runs:manage')
  async approve(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.approve(id);
    return this.response.success(result, 'Nómina aprobada');
  }

  @Post(':id/revert-approval')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:runs:manage')
  async revertApproval(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RevertPayrollApprovalDto,
  ) {
    const result = await this.payroll.revertApproval(id, dto?.reason);
    return this.response.success(result, 'Aprobación revertida');
  }

  @Post(':id/mark-paid')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:runs:manage')
  async markPaid(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.markPaid(id);
    return this.response.success(result, 'Nómina marcada como pagada');
  }

  /** QUI-1144: «Regularizar retención» from the organization (QUI-1125). */
  @Post(':id/regularize-withholdings')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:runs:manage')
  async regularizeWithholdings(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RegularizePayrollWithholdingsDto,
  ) {
    const result = await this.payroll.regularizeWithholdings(id, dto?.note);
    return this.response.success(result, 'Retención de la nómina regularizada');
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:runs:manage')
  async cancel(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.cancel(id);
    return this.response.success(result, 'Nómina cancelada');
  }

  @Post(':id/send')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:runs:manage')
  async send(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.sendToDian(id);
    return this.response.success(result, 'Nómina enviada a la DIAN');
  }
}
