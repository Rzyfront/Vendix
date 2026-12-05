import {
  Body,
  Controller,
  Delete,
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
import { CreateNoveltyDto } from '../../store/payroll/novelties/dto/create-novelty.dto';
import { UpdateNoveltyDto } from '../../store/payroll/novelties/dto/update-novelty.dto';
import { QueryOrgNoveltyDto } from './dto/org-payroll.dto';

/** F7b · T7.3 (F7-R14): payroll novelties from the organization. */
@Controller('organization/payroll/novelties')
@UseGuards(PermissionsGuard)
export class OrgPayrollNoveltiesController {
  constructor(
    private readonly payroll: OrgPayrollService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:payroll:novelties:read')
  async findAll(@Query() query: QueryOrgNoveltyDto) {
    const result = await this.payroll.listNovelties(query);
    return this.response.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Get(':id')
  @Permissions('organization:payroll:novelties:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.payroll.getNovelty(id));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('organization:payroll:novelties:create')
  async create(@Body() dto: CreateNoveltyDto) {
    const result = await this.payroll.createNovelty(dto);
    return this.response.created(result, 'Novedad creada');
  }

  @Patch(':id')
  @Permissions('organization:payroll:novelties:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateNoveltyDto,
  ) {
    const result = await this.payroll.updateNovelty(id, dto);
    return this.response.updated(result, 'Novedad actualizada');
  }

  @Delete(':id')
  @Permissions('organization:payroll:novelties:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.payroll.removeNovelty(id);
    return this.response.deleted('Novedad eliminada');
  }
}
