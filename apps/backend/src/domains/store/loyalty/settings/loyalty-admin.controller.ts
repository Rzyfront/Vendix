import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import {
  LoyaltyStoresQueryDto,
  UpdateLoyaltyPlatformDto,
  UpdateLoyaltyStoreDto,
} from '../dto/loyalty-admin.dto';
import { LOYALTY_ADMIN_PERMISSION } from '../loyalty.constants';
import { LoyaltySettingsService } from './loyalty-settings.service';

/** Vendix enciende la tarjeta de fidelidad para todas las tiendas o para algunas. */
@Controller('superadmin/loyalty')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Permissions(LOYALTY_ADMIN_PERMISSION)
export class LoyaltyAdminController {
  constructor(
    private readonly settings: LoyaltySettingsService,
    private readonly response: ResponseService,
  ) {}

  @Get('config')
  async config() {
    const { enabled, all_stores, google } = await this.settings.platform();
    return this.response.success({ enabled, all_stores, google });
  }

  @Patch('config')
  async updateConfig(@Body() dto: UpdateLoyaltyPlatformDto) {
    // Solo lo que llegó: un campo ausente no apaga nada.
    const patch = Object.fromEntries(
      (['enabled', 'all_stores', 'google'] as const)
        .filter((key) => dto[key] !== undefined && dto[key] !== null)
        .map((key) => [key, dto[key]]),
    );
    const { enabled, all_stores, google } = await this.settings.updatePlatform(
      patch,
      currentUser(),
    );
    return this.response.updated(
      { enabled, all_stores, google },
      'Configuración guardada',
    );
  }

  @Get('stores')
  async stores(@Query() { page, limit, search }: LoyaltyStoresQueryDto) {
    const { data, total } = await this.settings.listStores(page, limit, search);
    return this.response.paginated(data, total, page, limit);
  }

  @Patch('stores/:storeId')
  async updateStore(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() dto: UpdateLoyaltyStoreDto,
  ) {
    return this.response.updated(
      await this.settings.setAllowed(storeId, dto.allowed, currentUser()),
      'Tienda actualizada',
    );
  }
}

function currentUser(): number | null {
  return RequestContextService.getContext()?.user_id ?? null;
}
