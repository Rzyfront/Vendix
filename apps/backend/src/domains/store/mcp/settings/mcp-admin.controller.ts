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
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import {
  McpStoresQueryDto,
  UpdateMcpSettingsDto,
  UpdateMcpStoreBlockDto,
} from '../dto/mcp-connections.dto';
import { McpSettingsService } from './mcp-settings.service';

/** Vendix apaga las conexiones de IA en todas las tiendas o en una sola. */
@Controller('superadmin/mcp')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class McpAdminController {
  constructor(
    private readonly settings: McpSettingsService,
    private readonly response: ResponseService,
  ) {}

  @Get('config')
  async config() {
    return this.response.success({
      enabled: await this.settings.platformEnabled(),
    });
  }

  @Patch('config')
  async updateConfig(@Body() dto: UpdateMcpSettingsDto) {
    return this.response.updated(
      await this.settings.setPlatformEnabled(dto.enabled, currentUser()),
      'Configuración guardada',
    );
  }

  @Get('stores')
  async stores(@Query() { page, limit, search }: McpStoresQueryDto) {
    const { data, total } = await this.settings.listStores(page, limit, search);
    return this.response.paginated(data, total, page, limit);
  }

  @Get('stores/:storeId')
  async store(@Param('storeId', ParseIntPipe) storeId: number) {
    return this.response.success(await this.settings.switches(storeId));
  }

  @Patch('stores/:storeId')
  async updateStore(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() dto: UpdateMcpStoreBlockDto,
  ) {
    return this.response.updated(
      await this.settings.setBlocked(storeId, dto.blocked, currentUser()),
      'Tienda actualizada',
    );
  }
}

function currentUser(): number | null {
  return RequestContextService.getContext()?.user_id ?? null;
}
