import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  ParseIntPipe,
  UseGuards,
  Query,
} from '@nestjs/common';
import { ShippingService } from './shipping.service';
import { ShippingCalculatorService } from './shipping-calculator.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { CurrentStore } from '../../../common/decorators/current-store.decorator';
import { Public } from '../../../common/decorators/public.decorator';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import {
  CalculateShippingDto,
  QuoteManualShippingDto,
  QuotePickupShippingDto,
} from './dto/shipping_calc.dto';
import {
  CreateShippingMethodDto,
  UpdateShippingMethodDto,
  CreateShippingZoneDto,
  UpdateShippingZoneDto,
  CreateShippingRateDto,
  UpdateShippingRateDto,
} from './dto/shipping.dto';

@Controller('shipping')
@UseGuards(JwtAuthGuard)
export class ShippingController {
  constructor(
    private readonly shippingService: ShippingService,
    private readonly calculatorService: ShippingCalculatorService,
    private readonly responseService: ResponseService,
  ) {}

  // Declarada antes de cualquier GET con parámetro para que nada la capture.
  @Get('address-scope')
  async getAddressScope(@CurrentStore() storeId: number) {
    return this.calculatorService.resolveAddressScope(storeId);
  }

  // --- METHODS ---
  @Get('methods')
  async getMethods(@CurrentStore() storeId: number) {
    return this.shippingService.getMethods(storeId);
  }

  @Post('methods')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async createMethod(
    @CurrentStore() storeId: number,
    @Body() dto: CreateShippingMethodDto,
  ) {
    return this.shippingService.createMethod(storeId, dto);
  }

  @Put('methods/:id')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async updateMethod(
    @CurrentStore() storeId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateShippingMethodDto,
  ) {
    return this.shippingService.updateMethod(storeId, id, dto);
  }

  @Delete('methods/:id')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async deleteMethod(
    @CurrentStore() storeId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.shippingService.deleteMethod(storeId, id);
  }

  // --- ZONES ---
  @Get('zones')
  async getZones(@CurrentStore() storeId: number) {
    return this.shippingService.getZones(storeId);
  }

  @Post('zones')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async createZone(
    @CurrentStore() storeId: number,
    @Body() dto: CreateShippingZoneDto,
  ) {
    return this.shippingService.createZone(storeId, dto);
  }

  @Put('zones/:id')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async updateZone(
    @CurrentStore() storeId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateShippingZoneDto,
  ) {
    return this.shippingService.updateZone(storeId, id, dto);
  }

  @Delete('zones/:id')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async deleteZone(
    @CurrentStore() storeId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.shippingService.deleteZone(storeId, id);
  }

  // --- RATES ---
  @Get('zones/:zoneId/rates')
  async getRates(
    @CurrentStore() storeId: number,
    @Param('zoneId', ParseIntPipe) zoneId: number,
  ) {
    return this.shippingService.getRates(storeId, zoneId);
  }

  @Post('rates')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async createRate(
    @CurrentStore() storeId: number,
    @Body() dto: CreateShippingRateDto,
  ) {
    return this.shippingService.createRate(storeId, dto);
  }

  @Put('rates/:id')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async updateRate(
    @CurrentStore() storeId: number,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateShippingRateDto,
  ) {
    return this.shippingService.updateRate(storeId, id, dto);
  }

  @Delete('rates/:id')
  @UseGuards(PermissionsGuard)
  @Permissions('store:settings:write', 'store:settings:update')
  async deleteRate(
    @CurrentStore() storeId: number,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.shippingService.deleteRate(storeId, id);
  }

  // --- CALCULATOR ---
  // Hotfix pos-direccion-cliente (P2): solo se usa para poner a mano el
  // precio del envío, así que exige el permiso específico.
  @Post('manual-quote')
  @UseGuards(PermissionsGuard)
  @Permissions('store:pos:shipping_price_override')
  quoteManualShipping(
    @CurrentStore() storeId: number,
    @Body() dto: QuoteManualShippingDto,
  ) {
    return this.shippingService.quoteManualShipping(
      storeId,
      dto.shipping_method_id,
      dto.shipping_rate_id,
      dto.manual_shipping_price,
    );
  }

  @Post('pickup-quote')
  @UseGuards(PermissionsGuard)
  @Permissions('store:pos:access', 'store:orders:create', 'store:orders:update')
  async quotePickupShipping(
    @CurrentStore() storeId: number,
    @Body() dto: QuotePickupShippingDto,
  ) {
    const options = await this.calculatorService.quotePickupRates(
      storeId,
      dto.shipping_method_id,
    );
    return this.responseService.success(
      options,
      'Tarifas de recogida obtenidas exitosamente',
    );
  }

  @Public()
  @Post('calculate')
  async calculateAndGetRates(
    @Body() dto: CalculateShippingDto,
    @Query('store_id', ParseIntPipe) storeId: number,
  ) {
    // Manually set store context for public endpoint
    RequestContextService.setDomainContext(storeId);
    return this.calculatorService.calculateRates(
      storeId,
      dto.items,
      dto.address,
    );
  }
}
