import {
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { OptionalAuth } from '@common/decorators/optional-auth.decorator';
import { extractClientIp } from '@common/utils/client-ip.util';
import { EnrollLoyaltyDto, LoyaltyPreferencesDto, OrderOfferDto } from './dto/loyalty-public.dto';
import { EcommerceLoyaltyService } from './ecommerce-loyalty.service';
import { LoyaltySiteService, type SiteRequest } from './loyalty-site.service';

const CARD = 'x-loyalty-card';
const DEVICE = 'x-loyalty-device';
/** Por red, y en un local todos usan la misma. El tope por teléfono es de `LoyaltyLimitsService`. */
const SHARED_WIFI = { default: { limit: 120, ttl: 60_000 } };

/**
 * QUI-1492 — la tarjeta del cliente. El enlace es la única credencial y viaja en
 * un encabezado, nunca en la dirección. Sin caché.
 */
@Controller('ecommerce/loyalty')
@OptionalAuth()
@Throttle(SHARED_WIFI)
export class EcommerceLoyaltyController {
  constructor(
    private readonly loyalty: EcommerceLoyaltyService,
    private readonly sites: LoyaltySiteService,
  ) {}

  @Get('offer')
  @Header('Cache-Control', 'no-store')
  async offer(@Req() req: SiteRequest) {
    return { success: true, data: await this.loyalty.offer(await this.sites.resolve(req)) };
  }

  @Get('order-offer')
  @Header('Cache-Control', 'no-store')
  async orderOffer(@Req() req: SiteRequest, @Query() dto: OrderOfferDto, @Headers(CARD) token?: string) {
    return { success: true, data: await this.loyalty.orderOffer(await this.sites.resolve(req), dto, token) };
  }

  @Post('card/order')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async joinOrder(@Req() req: SiteRequest, @Body() dto: OrderOfferDto, @Headers(CARD) token?: string) {
    return { success: true, data: await this.loyalty.joinOrder(await this.sites.resolve(req), token, dto) };
  }

  @Get('rewards')
  @Header('Cache-Control', 'no-store')
  async rewards(@Req() req: SiteRequest, @Headers(CARD) token?: string) {
    return { success: true, data: await this.loyalty.onlineRewards(await this.sites.resolve(req), token) };
  }

  @Post('enroll')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async enroll(
    @Req() req: SiteRequest,
    @Body() dto: EnrollLoyaltyDto,
    @Headers(DEVICE) device?: string,
  ) {
    const site = await this.sites.resolve(req);
    return {
      success: true,
      data: await this.loyalty.enroll(site, dto, { ip: extractClientIp(req), device }),
    };
  }

  @Get('card')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async card(@Req() req: SiteRequest, @Headers(CARD) token?: string) {
    return { success: true, data: await this.loyalty.card(await this.sites.resolve(req), token) };
  }

  @Patch('card/preferences')
  @Header('Cache-Control', 'no-store')
  async preferences(
    @Req() req: SiteRequest,
    @Body() dto: LoyaltyPreferencesDto,
    @Headers(CARD) token?: string,
  ) {
    const site = await this.sites.resolve(req);
    return { success: true, data: await this.loyalty.updatePreferences(site, token, dto) };
  }

  @Post('card/reward/:id/prepare')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async prepareReward(
    @Req() req: SiteRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers(CARD) token?: string,
  ) {
    const site = await this.sites.resolve(req);
    return { success: true, data: await this.loyalty.prepareReward(site, token, id) };
  }

  @Post('card/google')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async google(@Req() req: SiteRequest, @Headers(CARD) token?: string) {
    const site = await this.sites.resolve(req);
    return { success: true, data: await this.loyalty.saveToGoogle(site, token) };
  }

  @Post('card/close')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async close(@Req() req: SiteRequest, @Headers(CARD) token?: string) {
    return { success: true, data: await this.loyalty.close(await this.sites.resolve(req), token) };
  }
}
