import {
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { VendixWhatsappConfigService } from '../../../vendix-whatsapp/config/vendix-whatsapp-config.service';
import {
  UpdateVendixWhatsappConfigDto,
  UpdateVendixWhatsappStoreDto,
} from '../../../vendix-whatsapp/dto/vendix-whatsapp-admin.dto';
import { VendixWhatsappStoresService } from '../../../vendix-whatsapp/stores/vendix-whatsapp-stores.service';
import { VendixWhatsappTemplatesService } from '../../../vendix-whatsapp/templates/vendix-whatsapp-templates.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { Roles } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';
import { RolesGuard } from '../../auth/guards/roles.guard';

/** QUI-1380 — el número de Vendix solo se administra aquí (S1). */
@Controller('superadmin/vendix-whatsapp')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class VendixWhatsappAdminController {
  constructor(
    private readonly config: VendixWhatsappConfigService,
    private readonly stores: VendixWhatsappStoresService,
    private readonly templates: VendixWhatsappTemplatesService,
    private readonly response: ResponseService,
  ) {}

  @Get('config')
  @Permissions('superadmin:social_sales:config:read')
  async getConfig() {
    return this.response.success(await this.config.masked());
  }

  @Patch('config')
  @Permissions('superadmin:social_sales:config:write')
  async updateConfig(@Body() dto: UpdateVendixWhatsappConfigDto) {
    return this.response.updated(await this.config.update(dto, currentUser()), 'Configuración guardada');
  }

  @Get('templates')
  @Permissions('superadmin:social_sales:config:read')
  async listTemplates() {
    return this.response.success(await this.templates.list());
  }

  @Post('templates/sync')
  @Permissions('superadmin:social_sales:config:write')
  async syncTemplates() {
    return this.response.success(await this.templates.sync(), 'Plantillas actualizadas');
  }

  @Post('templates/submit')
  @Permissions('superadmin:social_sales:config:write')
  async submitTemplates() {
    return this.response.success(await this.templates.submitMissing(), 'Plantillas enviadas a Meta');
  }

  @Get('stores')
  @Permissions('superadmin:social_sales:config:read')
  async listStores(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
    @Query('search', new DefaultValuePipe('')) search: string,
  ) {
    const safe_page = Math.max(1, page);
    const safe_limit = Math.min(100, Math.max(1, limit));
    const { data, total } = await this.stores.listForVendix(
      safe_page,
      safe_limit,
      String(search).slice(0, 100),
    );
    return this.response.paginated(data, total, safe_page, safe_limit);
  }

  @Patch('stores/:store_id')
  @Permissions('superadmin:social_sales:config:write')
  async updateStore(
    @Param('store_id', ParseIntPipe) store_id: number,
    @Body() dto: UpdateVendixWhatsappStoreDto,
  ) {
    return this.response.updated(
      await this.stores.updateByVendix(store_id, dto, currentUser()),
      'Tienda actualizada',
    );
  }
}

function currentUser(): number | null {
  return RequestContextService.getContext()?.user_id ?? null;
}
