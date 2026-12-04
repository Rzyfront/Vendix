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
import {
  CreateOrgEmployeeDto,
  QueryOrgEmployeeDto,
  UpdateOrgEmployeeDto,
} from './dto/org-payroll.dto';

/**
 * F7b · T7.3 (F7-R14, F7-R16): employees from the organization panel. Mirrors
 * `store/payroll/employees`; the permissions are the organization twins.
 */
@Controller('organization/payroll/employees')
@UseGuards(PermissionsGuard)
export class OrgPayrollEmployeesController {
  constructor(
    private readonly payroll: OrgPayrollService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:payroll:employees:read')
  async findAll(@Query() query: QueryOrgEmployeeDto) {
    const result = await this.payroll.listEmployees(query);
    return this.response.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Get(':id')
  @Permissions('organization:payroll:employees:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.payroll.getEmployee(id));
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Permissions('organization:payroll:employees:create')
  async create(@Body() dto: CreateOrgEmployeeDto) {
    const result = await this.payroll.createEmployee(dto);
    return this.response.success(result, 'Empleado creado');
  }

  @Patch(':id')
  @Permissions('organization:payroll:employees:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateOrgEmployeeDto,
  ) {
    const result = await this.payroll.updateEmployee(id, dto);
    return this.response.success(result, 'Empleado actualizado');
  }

  @Patch(':id/terminate')
  @Permissions('organization:payroll:employees:update')
  async terminate(@Param('id', ParseIntPipe) id: number) {
    const result = await this.payroll.terminateEmployee(id);
    return this.response.success(result, 'Empleado retirado');
  }
}
