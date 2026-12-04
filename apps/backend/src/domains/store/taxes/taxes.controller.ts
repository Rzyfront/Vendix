import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { TaxesService } from './taxes.service';
import {
  CreateTaxCategoryDto,
  UpdateTaxCategoryDto,
  TaxCategoryQueryDto,
  SeedDefaultTaxesDto,
} from './dto';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { Req } from '@nestjs/common';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { ResponseService } from '@common/responses/response.service';
import { DefaultTaxesSeederService } from '@common/services/default-taxes-seeder.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { ApiOperation } from '@nestjs/swagger';

@Controller('store/taxes')
@UseGuards(PermissionsGuard)
export class TaxesController {
  constructor(
    private readonly taxesService: TaxesService,
    private readonly responseService: ResponseService,
    private readonly defaultTaxesSeeder: DefaultTaxesSeederService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  @ApiOperation({
    summary:
      'Crear de una vez los impuestos estándar del país de la tienda',
  })
  @Post('seed-default')
  @Permissions('store:taxes:create')
  @HttpCode(HttpStatus.CREATED)
  async seedDefault(@Body() body: SeedDefaultTaxesDto) {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(
        ErrorCodes.STORE_CONTEXT_001,
        'Store context required to seed default taxes.',
      );
    }
    const organization_id = RequestContextService.getOrganizationId();
    if (organization_id) {
      const fiscalScope =
        await this.fiscalScope.requireFiscalScope(organization_id);
      if (fiscalScope === 'ORGANIZATION') {
        throw new VendixHttpException(ErrorCodes.TAX_MANAGED_BY_ORGANIZATION_001);
      }
    }
    const result = await this.defaultTaxesSeeder.seed({
      scope: 'STORE',
      store_id,
      organization_id,
      force: body.force,
    });
    return this.responseService.created(
      result,
      'Default Colombian taxes seeded successfully',
    );
  }

  @ApiOperation({
    summary:
      'Crear una categoría de impuesto (IVA, INC, exento) con su tarifa y su tipo fiscal',
  })
  @Post()
  @Permissions('store:taxes:create')
  async create(
    @Body() createTaxCategoryDto: CreateTaxCategoryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const tax = await this.taxesService.create(
      createTaxCategoryDto,
      req.user,
    );
    return this.responseService.created(
      tax,
      'Categoría de impuesto creada exitosamente',
    );
  }

  @ApiOperation({
    summary:
      'Listar las categorías de impuesto de la tienda',
  })
  @Get()
  @Permissions('store:taxes:read')
  async findAll(@Query() query: TaxCategoryQueryDto) {
    const result = await this.taxesService.findAll(query);

    if (result.data && result.meta) {
      return this.responseService.paginated(
        result.data,
        result.meta.total,
        result.meta.page,
        result.meta.limit,
        'Categorías de impuestos obtenidas exitosamente',
      );
    } else {
      return this.responseService.success(
        result,
        'Categorías de impuestos obtenidas exitosamente',
      );
    }
  }

  @ApiOperation({
    summary:
      'Contar las categorías de impuesto de la tienda (todas las páginas)',
  })
  @Get('stats')
  @Permissions('store:taxes:read')
  async getStats() {
    const stats = await this.taxesService.getStats();
    return this.responseService.success(
      stats,
      'Estadísticas de impuestos obtenidas exitosamente',
    );
  }

  @ApiOperation({
    summary:
      'Ver el detalle de una categoría de impuesto',
  })
  @Get(':id')
  @Permissions('store:taxes:read')
  async findOne(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const tax = await this.taxesService.findOne(id, req.user);
    return this.responseService.success(
      tax,
      'Categoría de impuesto obtenida exitosamente',
    );
  }

  @ApiOperation({
    summary:
      'Editar una categoría de impuesto: nombre, tarifa o tipo fiscal',
  })
  @Patch(':id')
  @Permissions('store:taxes:update')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() updateTaxCategoryDto: UpdateTaxCategoryDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const tax = await this.taxesService.update(
      id,
      updateTaxCategoryDto,
      req.user,
    );
    return this.responseService.updated(
      tax,
      'Categoría de impuesto actualizada exitosamente',
    );
  }

  @ApiOperation({
    summary:
      'Archivar una categoría de impuesto',
  })
  @Delete(':id')
  @Permissions('store:taxes:delete')
  async remove(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const tax = await this.taxesService.remove(id, req.user);
    return this.responseService.updated(
      tax,
      'Categoría de impuesto archivada. Puedes restaurarla cuando quieras.',
    );
  }

  @Post(':id/restore')
  @Permissions('store:taxes:update')
  async restore(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const tax = await this.taxesService.restore(id, req.user);
    return this.responseService.updated(
      tax,
      'Categoría de impuesto restaurada',
    );
  }
}
