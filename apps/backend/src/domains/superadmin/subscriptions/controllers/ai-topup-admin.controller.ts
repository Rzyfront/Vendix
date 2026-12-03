import {
  Body,
  Controller,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { AiTopupService } from '../../../store/subscriptions/services/ai-topup.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { ReverseAiTopupDto } from '../dto/reverse-ai-topup.dto';

/**
 * Cuotas de IA T7 (review r1, P2-2) — support action over a store's paid AI
 * top-up. Marks it reversed (refund / chargeback / void): its unused tokens
 * stop counting at once; tokens already spent are never turned into a
 * negative balance or a debt.
 */
@ApiTags('Superadmin Subscriptions - AI Top-ups')
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Controller('superadmin/subscriptions/ai-topups')
export class AiTopupAdminController {
  constructor(
    private readonly topups: AiTopupService,
    private readonly responseService: ResponseService,
  ) {}

  @Post(':id/reverse')
  @Permissions('superadmin:subscriptions')
  @ApiOperation({ summary: 'Reverse a paid AI top-up (refund/chargeback/void)' })
  async reverse(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReverseAiTopupDto,
  ) {
    const user = RequestContextService.getContext();
    const result = await this.topups.reverse(id, {
      reason: dto.reason,
      source: 'superadmin',
      note: dto.note ?? null,
      actorUserId: user?.user_id ?? null,
    });
    return this.responseService.success(result, 'AI top-up reversed');
  }
}
