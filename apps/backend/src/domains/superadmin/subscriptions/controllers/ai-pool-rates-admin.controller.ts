import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { UpdateAiPoolRatesDto } from '../dto/update-ai-pool-rates.dto';
import { AiPoolRatesAdminService } from '../services/ai-pool-rates-admin.service';

/** QUI-1477 — equivalences of the single AI balance. */
@ApiTags('Superadmin Subscriptions - AI rates')
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Controller('superadmin/subscriptions/ai-rates')
export class AiPoolRatesAdminController {
  constructor(
    private readonly service: AiPoolRatesAdminService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('superadmin:subscriptions')
  @ApiOperation({ summary: 'Tokens each AI use takes from the balance' })
  async get() {
    return this.responseService.success(
      await this.service.get(),
      'Equivalencias de IA obtenidas',
    );
  }

  @Patch()
  @Permissions('superadmin:subscriptions')
  @ApiOperation({ summary: 'Change the AI equivalences (applies from now on)' })
  async update(@Body() dto: UpdateAiPoolRatesDto) {
    const userId = RequestContextService.getUserId() ?? null;
    return this.responseService.updated(
      await this.service.update(dto, userId),
      'Equivalencias de IA guardadas',
    );
  }
}
