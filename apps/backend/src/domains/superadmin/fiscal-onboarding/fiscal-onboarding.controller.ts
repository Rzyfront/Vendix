import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import { ResponseService } from '@common/responses/response.service';
import { FiscalOnboardingQueryDto } from './dto/fiscal-onboarding-query.dto';
import { FiscalOnboardingService } from './fiscal-onboarding.service';

/**
 * QUI-1082 — fiscal onboarding of every tenant, for the platform team.
 *
 * Crosses the tenant boundary on purpose (platform operation queue), so it is
 * super-admin only, like the certificates queue (`superadmin:read`).
 */
@ApiTags('Super Admin · Fiscal onboarding')
@Controller('superadmin/fiscal-onboarding')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class FiscalOnboardingController {
  constructor(
    private readonly service: FiscalOnboardingService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('superadmin:read')
  @ApiOperation({
    summary:
      'Tiendas/organizaciones que empezaron su configuración fiscal, con estado derivado',
  })
  @ApiResponse({ status: 200, description: 'Onboarding fiscal paginado' })
  async list(@Query() query: FiscalOnboardingQueryDto) {
    const result = await this.service.list(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Onboarding fiscal obtenido',
      undefined,
      { summary: result.summary, plans: result.plans },
    );
  }
}
