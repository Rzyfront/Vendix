import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  ParseIntPipe,
  UseGuards,
} from '@nestjs/common';
import { PayrollRulesService } from './payroll-rules.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../../common/responses/response.service';
import { UpdatePayrollRulesDto } from './dto/update-payroll-rules.dto';

/** FQ1 · TQ1.2 (N-04): permisos `store:payroll:rules:read|update` del seed. */
@Controller('store/payroll/rules')
@UseGuards(PermissionsGuard)
export class PayrollRulesController {
  constructor(
    private readonly payroll_rules_service: PayrollRulesService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:payroll:rules:read')
  async getConfiguredYears() {
    const result = await this.payroll_rules_service.getConfiguredYears();
    return this.response_service.success(result);
  }

  @Get('available-updates')
  @Permissions('store:payroll:rules:read')
  async getAvailableUpdates() {
    const updates = await this.payroll_rules_service.getAvailableUpdates();
    return this.response_service.success(updates);
  }

  @Post(':year/apply-defaults')
  @Permissions('store:payroll:rules:update')
  async applySystemDefaults(@Param('year', ParseIntPipe) year: number) {
    const rules = await this.payroll_rules_service.applySystemDefaults(year);
    return this.response_service.success(rules);
  }

  @Get(':year')
  @Permissions('store:payroll:rules:read')
  async getRulesForYear(@Param('year') year: string) {
    const result = await this.payroll_rules_service.getRulesForYear(+year);
    return this.response_service.success(result);
  }

  /** Por debajo de estas cifras, lo guardado no rige. */
  @Get(':year/legal-minimums')
  @Permissions('store:payroll:rules:read')
  async getLegalMinimums(@Param('year', ParseIntPipe) year: number) {
    const result = await this.payroll_rules_service.getLegalMinimums(year);
    return this.response_service.success(result);
  }

  @Patch(':year')
  @Permissions('store:payroll:rules:update')
  async updateRulesForYear(
    @Param('year') year: string,
    @Body() dto: UpdatePayrollRulesDto,
  ) {
    const result = await this.payroll_rules_service.updateRulesForYear(
      +year,
      dto,
    );
    return this.response_service.success(
      result,
      'Payroll rules updated successfully',
    );
  }
}
