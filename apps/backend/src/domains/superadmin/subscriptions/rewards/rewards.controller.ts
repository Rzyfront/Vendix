import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import {
  GrantRewardDto,
  RewardsQueryDto,
  RewardStoresQueryDto,
  StoreCouponDto,
} from './rewards.dto';
import { RewardsService } from './rewards.service';
import { StoreCouponService } from './store-coupon.service';

const actor = () => RequestContextService.getContext()?.user_id ?? null;

/** QUI-1531 — rewards to stores with an active subscription. */
@ApiTags('Superadmin Subscriptions - Rewards')
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Controller('superadmin/subscriptions/rewards')
export class RewardsController {
  constructor(
    private readonly rewards: RewardsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('superadmin:subscriptions')
  @ApiOperation({ summary: 'Recompensas entregadas' })
  async list(@Query() query: RewardsQueryDto) {
    const { data, total, page, limit } = await this.rewards.list(query);
    return this.responseService.paginated(data, total, page, limit);
  }

  @Get('stores')
  @Permissions('superadmin:subscriptions')
  @ApiOperation({ summary: 'Tiendas con suscripción activa' })
  async stores(@Query() query: RewardStoresQueryDto) {
    return this.responseService.success(await this.rewards.stores(query.search));
  }

  @Get('stores/:storeId/options')
  @Permissions('superadmin:subscriptions')
  @ApiOperation({ summary: 'Qué se le puede dar a una tienda' })
  async options(@Param('storeId', ParseIntPipe) storeId: number) {
    return this.responseService.success(await this.rewards.options(storeId));
  }

  @Post()
  @Permissions('superadmin:subscriptions:update')
  @ApiOperation({ summary: 'Da una recompensa: sin cobro ni factura' })
  async grant(@Body() dto: GrantRewardDto) {
    return this.responseService.success(
      await this.rewards.grant(dto, actor()),
      'Recompensa entregada',
    );
  }
}

/** QUI-1531 — coupon added to a store from its file. */
@ApiTags('Superadmin Subscriptions - Store Coupon')
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Controller('superadmin/subscriptions/stores')
export class StoreCouponController {
  constructor(
    private readonly coupons: StoreCouponService,
    private readonly responseService: ResponseService,
  ) {}

  @Post(':storeId/coupon/validate')
  @Permissions('superadmin:subscriptions:update')
  @ApiOperation({ summary: 'Revisa un cupón sin aplicarlo' })
  async validate(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() dto: StoreCouponDto,
  ) {
    return this.responseService.success(
      await this.coupons.check(storeId, dto.code),
    );
  }

  @Post(':storeId/coupon')
  @Permissions('superadmin:subscriptions:update')
  @ApiOperation({ summary: 'Agrega un cupón a la tienda' })
  async apply(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() dto: StoreCouponDto,
  ) {
    return this.responseService.success(
      await this.coupons.apply(storeId, dto.code, actor()),
      'Cupón agregado',
    );
  }
}
