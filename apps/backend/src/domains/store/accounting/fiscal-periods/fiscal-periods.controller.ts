import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { UseGuards } from '@nestjs/common';
import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FiscalPeriodsService } from './fiscal-periods.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { CreateFiscalPeriodDto } from './dto/create-fiscal-period.dto';
import { UpdateFiscalPeriodDto } from './dto/update-fiscal-period.dto';
import { ReopenFiscalPeriodDto } from './dto/reopen-fiscal-period.dto';

@Controller('store/accounting/fiscal-periods')
@UseGuards(PermissionsGuard)
export class FiscalPeriodsController {
  constructor(
    private readonly fiscal_periods_service: FiscalPeriodsService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:accounting:fiscal_periods:read')
  async findAll() {
    const result = await this.fiscal_periods_service.findAll();
    return this.response_service.success(result);
  }

  @Get(':id/close-preflight')
  @Permissions('store:accounting:fiscal_periods:read')
  async closePreflight(@Param('id') id: string) {
    const result = await this.fiscal_periods_service.closePreflight(+id);
    return this.response_service.success(result);
  }

  @Get(':id')
  @Permissions('store:accounting:fiscal_periods:read')
  async findOne(@Param('id') id: string) {
    const result = await this.fiscal_periods_service.findOne(+id);
    return this.response_service.success(result);
  }

  @Post()
  @Permissions('store:accounting:fiscal_periods:create')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() create_dto: CreateFiscalPeriodDto) {
    const result = await this.fiscal_periods_service.create(create_dto);
    return this.response_service.success(
      result,
      'Fiscal period created successfully',
    );
  }

  @Put(':id')
  @Permissions('store:accounting:fiscal_periods:update')
  async update(
    @Param('id') id: string,
    @Body() update_dto: UpdateFiscalPeriodDto,
  ) {
    const result = await this.fiscal_periods_service.update(+id, update_dto);
    return this.response_service.success(
      result,
      'Fiscal period updated successfully',
    );
  }

  @Patch(':id/close')
  @Permissions('store:accounting:fiscal_periods:update')
  @HttpCode(HttpStatus.OK)
  async close(@Param('id') id: string) {
    const result = await this.fiscal_periods_service.close(+id);
    return this.response_service.success(
      result,
      'Fiscal period closed successfully',
    );
  }

  @Patch(':id/reopen')
  @Permissions('store:accounting:fiscal_periods:update')
  @HttpCode(HttpStatus.OK)
  async reopen(@Param('id') id: string, @Body() dto: ReopenFiscalPeriodDto) {
    const result = await this.fiscal_periods_service.reopen(+id, dto.reason);
    return this.response_service.success(
      result,
      'Fiscal period reopened successfully',
    );
  }

  @Delete(':id')
  @Permissions('store:accounting:fiscal_periods:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string) {
    await this.fiscal_periods_service.remove(+id);
    return this.response_service.success(
      null,
      'Fiscal period deleted successfully',
    );
  }
}
