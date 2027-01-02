import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { IndustryModule } from '../../../common/decorators/industry-module.decorator';
import { IndustryModuleGuard } from '../../../common/guards/industry-module.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { DispatchCouriersService } from './dispatch-couriers.service';
import { DispatchCourierNameDto, MergeDispatchCourierDto } from './dto';

/**
 * Domiciliarios rápidos. Quien despacha los ve; gestionarlos exige el permiso
 * de ajustes de la tienda. Un nombre nuevo se guarda solo al despachar.
 */
@Controller('store/dispatch-couriers')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('orders_dispatch_notes')
export class DispatchCouriersController {
  constructor(
    private readonly couriers: DispatchCouriersService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  // Cualquiera de los tres basta.
  @Permissions(
    'store:dispatch_notes:deliver',
    'store:dispatch_notes:create',
    'store:settings:update',
  )
  async findAll() {
    return this.responseService.success(
      await this.couriers.findAll(),
      'Domiciliarios obtenidos',
    );
  }

  @Post()
  @Permissions('store:settings:update')
  async create(@Body() dto: DispatchCourierNameDto) {
    return this.responseService.created(
      await this.couriers.create(dto),
      'Domiciliario guardado',
    );
  }

  @Patch(':id')
  @Permissions('store:settings:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DispatchCourierNameDto,
  ) {
    return this.responseService.success(
      await this.couriers.update(id, dto),
      'Domiciliario guardado',
    );
  }

  @Post(':id/merge')
  @Permissions('store:settings:update')
  async merge(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: MergeDispatchCourierDto,
  ) {
    return this.responseService.success(
      await this.couriers.merge(id, dto.into_id),
      'Domiciliarios unidos',
    );
  }

  @Delete(':id')
  @Permissions('store:settings:update')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.couriers.remove(id),
      'Domiciliario borrado',
    );
  }
}
