import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';

import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../../common/responses/response.service';
import { UpdateBudgetDto } from '../../../store/accounting/budgets/dto/update-budget.dto';
import { UpdateBudgetLinesDto } from '../../../store/accounting/budgets/dto/update-budget-lines.dto';
import { QueryBudgetDto } from '../../../store/accounting/budgets/dto/query-budget.dto';
import { OrgLegacyRecordsService } from './org-legacy-records.service';

/**
 * F1 r4 P1-1: presupuestos de la organización (`store_id null`), editables
 * solo desde aquí. La lectura incluye los de las tiendas; la escritura, solo
 * los de la organización.
 */
@Controller('organization/accounting/budgets')
@UseGuards(PermissionsGuard)
export class OrgBudgetsController {
  constructor(
    private readonly records: OrgLegacyRecordsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:accounting:budgets:read')
  async findAll(@Query() query: QueryBudgetDto) {
    return this.responseService.success(
      await this.records.findAllBudgets(query),
    );
  }

  @Get(':id')
  @Permissions('organization:accounting:budgets:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.records.findOneBudget(id));
  }

  @Patch(':id')
  @Permissions('organization:accounting:budgets:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateBudgetDto,
  ) {
    return this.responseService.success(
      await this.records.updateBudget(id, dto),
      'Presupuesto actualizado',
    );
  }

  @Patch(':id/lines')
  @Permissions('organization:accounting:budgets:update')
  async updateLines(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateBudgetLinesDto,
  ) {
    return this.responseService.success(
      await this.records.updateBudgetLines(id, dto),
      'Líneas del presupuesto actualizadas',
    );
  }

  @Patch(':id/approve')
  @Permissions('organization:accounting:budgets:update')
  async approve(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.records.approveBudget(id),
      'Presupuesto aprobado',
    );
  }

  @Patch(':id/activate')
  @Permissions('organization:accounting:budgets:update')
  async activate(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.records.activateBudget(id),
      'Presupuesto activado',
    );
  }

  @Patch(':id/close')
  @Permissions('organization:accounting:budgets:update')
  async close(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.records.closeBudget(id),
      'Presupuesto cerrado',
    );
  }

  @Delete(':id')
  @Permissions('organization:accounting:budgets:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.records.removeBudget(id),
      'Presupuesto eliminado',
    );
  }
}
