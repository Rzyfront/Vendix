import {
  Body,
  Controller,
  Get,
  Header,
  ParseFloatPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { OptionalAuth } from '@common/decorators/optional-auth.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AddiCheckoutService } from './addi-checkout.service';
import { AddiOrderDto, StartAddiOrderDto } from './dto/addi-checkout.dto';

/** QUI-1406 · Paying an order of the online store with Addi, also as a guest. */
@Controller('ecommerce/checkout/addi')
@UseGuards(JwtAuthGuard)
export class AddiCheckoutController {
  constructor(private readonly addi: AddiCheckoutService) {}

  @Get('availability')
  @OptionalAuth()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async availability(@Query('amount', ParseFloatPipe) amount: number) {
    return { success: true, data: await this.addi.availability(amount) };
  }

  @Post('start')
  @OptionalAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async start(@Body() dto: StartAddiOrderDto) {
    return { success: true, data: await this.addi.start(dto) };
  }

  @Get('status')
  @OptionalAuth()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  async status(@Query() dto: AddiOrderDto) {
    return { success: true, data: await this.addi.status(dto) };
  }

  @Post('abandon')
  @OptionalAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async abandon(@Body() dto: AddiOrderDto) {
    return { success: true, data: await this.addi.abandon(dto) };
  }
}
