import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { OrgPayrollService } from './org-payroll.service';
import { CreateSettlementDto } from '../../store/payroll/settlements/dto/create-settlement.dto';
import { ApproveSettlementDto } from '../../store/payroll/settlements/dto/approve-settlement.dto';
import { QueryOrgSettlementDto } from './dto/org-payroll.dto';

/** F7b · T7.3 (F7-R14): contract settlements from the organization. */
@Controller('organization/payroll/settlements')
@UseGuards(PermissionsGuard)
export class OrgPayrollSettlementsController {
  constructor(
    private readonly payroll: OrgPayrollService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:payroll:settlements:read')
  async findAll(@Query() query: QueryOrgSettlementDto) {
    const result = await this.payroll.listSettlements(query);
    return this.response.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Get(':id')
  @Permissions('organization:payroll:settlements:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.payroll.getSettlement(id));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('organization:payroll:settlements:create')
  async create(@Body() dto: CreateSettlementDto) {
    const result = await this.payroll.createSettlement(dto);
    return this.response.success(result, 'Liquidación creada y calculada');
  }

  @Post(':id/recalculate')
  @HttpCode(HttpStatus.OK)
  @Permissions('organization:payroll:settlements:manage')
  async recalculate(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.recalculateSettlement(id);
    return this.response.success(result, 'Liquidación recalculada');
  }

  @Patch(':id/approve')
  @Permissions('organization:payroll:settlements:manage')
  async approve(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApproveSettlementDto,
  ) {
    const result = await this.payroll.approveSettlement(id, dto);
    return this.response.success(result, 'Liquidación aprobada');
  }

  @Patch(':id/pay')
  @Permissions('organization:payroll:settlements:manage')
  async pay(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.paySettlement(id);
    return this.response.success(result, 'Liquidación pagada');
  }

  @Patch(':id/cancel')
  @Permissions('organization:payroll:settlements:manage')
  async cancel(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.cancelSettlement(id);
    return this.response.success(result, 'Liquidación cancelada');
  }
}
