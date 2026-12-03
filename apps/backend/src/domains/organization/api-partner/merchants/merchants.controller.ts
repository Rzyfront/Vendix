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
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ApiPartnerMerchantsService } from './merchants.service';
import { CreateMerchantDto, ListMerchantsQueryDto } from './dto/merchants.dto';

/**
 * Comercios del aliado API (S4). La organización sale del contexto de la
 * petición; el servicio responde 403 si no es `API_PARTNER`.
 */
@Controller('organization/api-partner/merchants')
@UseGuards(PermissionsGuard)
export class ApiPartnerMerchantsController {
  constructor(
    private readonly merchants: ApiPartnerMerchantsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:stores:read')
  async list(@Query() query: ListMerchantsQueryDto) {
    const result = await this.merchants.list(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Comercios obtenidos exitosamente',
    );
  }

  @Post()
  @Permissions('organization:stores:create')
  async create(@Body() dto: CreateMerchantDto) {
    const merchant = await this.merchants.create(dto);
    return this.responseService.created(
      merchant,
      'Comercio agregado exitosamente',
    );
  }

  @Get(':id')
  @Permissions('organization:stores:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const merchant = await this.merchants.findOne(id);
    return this.responseService.success(
      merchant,
      'Comercio obtenido exitosamente',
    );
  }
}
