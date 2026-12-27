import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { RequestContextService } from '@common/context/request-context.service';
import { TenantContextRunner } from '@common/context/tenant-context-runner.service';
import { ResponseService } from '@common/responses/response.service';

import { Permissions } from '../../auth/decorators/permissions.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { RunPayrollTestSetDto } from '../../store/payroll/dian-test-set/dto/run-payroll-test-set.dto';
import { PayrollTestSetService } from '../../store/payroll/dian-test-set/payroll-test-set.service';
import { toTenantTarget, type TenantScopeSegment } from './dto/tenant-scope-param.dto';

interface RequestWithUser {
  user?: { id?: number; email?: string };
}

/**
 * Payroll test set of a tenant, from the super admin console. Same service as
 * the store, run inside the tenant's context: the job must be queued there too,
 * because it carries that context to the worker.
 */
@ApiTags('Super Admin - Consola de tenants (DIAN)')
@Controller(
  'superadmin/tenants/:scope/:tenantId/invoicing/dian-config/:configId/payroll-test-set',
)
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class TenantPayrollTestSetController {
  constructor(
    private readonly runner: TenantContextRunner,
    private readonly service: PayrollTestSetService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('superadmin:tenants:dian:read')
  @ApiOperation({ summary: 'Set de pruebas de nómina electrónica del tenant' })
  async getView(
    @Req() req: RequestWithUser,
    @Param('scope') scope: TenantScopeSegment,
    @Param('tenantId', ParseIntPipe) tenantId: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.run(req, scope, tenantId, () => this.service.getView(configId));
  }

  @Post()
  @Permissions('superadmin:tenants:dian:write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Enviar el set de pruebas de nómina del tenant' })
  async send(
    @Req() req: RequestWithUser,
    @Param('scope') scope: TenantScopeSegment,
    @Param('tenantId', ParseIntPipe) tenantId: number,
    @Param('configId', ParseIntPipe) configId: number,
    @Body() dto: RunPayrollTestSetDto,
  ) {
    return this.run(req, scope, tenantId, () =>
      this.service.requestSend(configId, dto),
    );
  }

  @Post('check')
  @Permissions('superadmin:tenants:dian:write')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Consultar el set de pruebas de nómina del tenant' })
  async check(
    @Req() req: RequestWithUser,
    @Param('scope') scope: TenantScopeSegment,
    @Param('tenantId', ParseIntPipe) tenantId: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.run(req, scope, tenantId, () =>
      this.service.requestCheck(configId),
    );
  }

  @Post('confirm')
  @Permissions('superadmin:tenants:dian:promote')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirmar que el portal muestra «Habilitado»' })
  async confirm(
    @Req() req: RequestWithUser,
    @Param('scope') scope: TenantScopeSegment,
    @Param('tenantId', ParseIntPipe) tenantId: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.run(req, scope, tenantId, () =>
      this.service.confirmPortalApproval(configId),
    );
  }

  @Post('reopen')
  @Permissions('superadmin:tenants:dian:promote')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reabrir un set confirmado por error' })
  async reopen(
    @Req() req: RequestWithUser,
    @Param('scope') scope: TenantScopeSegment,
    @Param('tenantId', ParseIntPipe) tenantId: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.run(req, scope, tenantId, () =>
      this.service.reopen(configId),
    );
  }

  private async run<T>(
    req: RequestWithUser,
    scope: string,
    tenantId: number,
    fn: () => Promise<T>,
  ) {
    const actor = { user_id: req.user?.id, email: req.user?.email };
    const permissions = RequestContextService.getContext()?.permissions ?? [];
    const result = await this.runner.runAsTenant(
      toTenantTarget(scope, tenantId),
      { actor, permissions },
      fn,
    );
    return this.response.success(result);
  }
}
