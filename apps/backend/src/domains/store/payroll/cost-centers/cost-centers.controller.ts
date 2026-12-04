import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { CostCentersService } from './cost-centers.service';
import {
  CreateCostCenterDto,
  QueryCostCentersDto,
  UpdateCostCenterDto,
} from './dto/cost-center.dto';

/**
 * FV6 fix1 (P-FV6.1 = A): centros de costo de la tienda. Se leen con el
 * permiso de empleados (donde se asignan) y se crean o editan con el de la
 * configuración de nómina (donde se administran).
 */
@ApiTags('Store Payroll Cost Centers')
@Controller('store/payroll/cost-centers')
@UseGuards(PermissionsGuard)
export class CostCentersController {
  constructor(
    private readonly costCenters: CostCentersService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('store:payroll:employees:read')
  @ApiOperation({ summary: 'List the cost centers of the current store' })
  async findAll(@Query() query: QueryCostCentersDto) {
    const data = await this.costCenters.findAll({ include_inactive: query.include_inactive });
    return this.response.success(data);
  }

  @Post()
  @Permissions('store:payroll:settings:write')
  @ApiOperation({ summary: 'Create a cost center in the current store' })
  async create(@Body() dto: CreateCostCenterDto) {
    const data = await this.costCenters.create(dto);
    return this.response.created(data, 'Centro de costo creado');
  }

  @Patch(':id')
  @Permissions('store:payroll:settings:write')
  @ApiOperation({ summary: 'Update a cost center of the current store' })
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateCostCenterDto) {
    const data = await this.costCenters.update(id, dto);
    return this.response.updated(data, 'Centro de costo actualizado');
  }
}
