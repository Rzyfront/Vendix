import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { SkipSubscriptionGate } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import {
  CreateMcpConnectionDto,
  McpActivityQueryDto,
  UpdateMcpConnectionModeDto,
  UpdateMcpSettingsDto,
} from '../dto/mcp-connections.dto';
import {
  MCP_CONNECT_PERMISSION,
  MCP_MANAGE_PERMISSION,
} from '../mcp.constants';
import { McpConnectionsService } from './mcp-connections.service';

/** Conexiones de IA. Solo con sesión del panel: una llave nunca entra aquí. */
@Controller('store/integrations/mcp')
@UseGuards(PermissionsGuard)
export class McpConnectionsController {
  constructor(
    private readonly connections: McpConnectionsService,
    private readonly response: ResponseService,
  ) {}

  @Get('settings')
  @Permissions(MCP_CONNECT_PERMISSION)
  async settings() {
    return this.response.success(await this.connections.getSettings());
  }

  @Put('settings')
  @Permissions(MCP_MANAGE_PERMISSION)
  async updateSettings(@Body() dto: UpdateMcpSettingsDto) {
    return this.response.updated(
      await this.connections.setEnabled(dto.enabled),
      dto.enabled ? 'Conexión encendida' : 'Conexión apagada',
    );
  }

  /** La guía no va en la web pública: solo la recibe quien puede conectar. */
  @Get('guide')
  @Permissions(MCP_CONNECT_PERMISSION)
  guide() {
    return this.response.success(this.connections.guide());
  }

  @Get('connections')
  @Permissions(MCP_CONNECT_PERMISSION)
  async list() {
    return this.response.success(await this.connections.list());
  }

  /** `secret` se muestra una vez y no se puede recuperar. */
  @Post('connections')
  @Permissions(MCP_CONNECT_PERMISSION)
  async create(@Body() dto: CreateMcpConnectionDto) {
    return this.response.created(
      await this.connections.create(dto),
      'Conexión creada. Copia la llave ahora: no se vuelve a mostrar.',
    );
  }

  /**
   * Solo consultar, o también proponer cambios. Conserva la llave. Quitar
   * permisos se puede siempre, también con el plan vencido; darlos con el plan
   * vencido no sirve de nada: `McpPrincipalService` rechaza cada petición.
   */
  @Put('connections/:id/mode')
  @SkipSubscriptionGate()
  @Permissions(MCP_CONNECT_PERMISSION)
  async setMode(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateMcpConnectionModeDto,
  ) {
    return this.response.updated(
      await this.connections.setMode(id, dto),
      dto.can_propose
        ? 'Ahora consulta y propone cambios'
        : 'Ahora solo consulta',
    );
  }

  /** Desconectar siempre se puede, también con el plan vencido. */
  @Delete('connections/:id')
  @HttpCode(200)
  @SkipSubscriptionGate()
  @Permissions(MCP_CONNECT_PERMISSION)
  async revoke(@Param('id', ParseIntPipe) id: number) {
    return this.response.updated(
      await this.connections.revoke(id),
      'Conexión desconectada',
    );
  }

  @Get('connections/:id/activity')
  @Permissions(MCP_CONNECT_PERMISSION)
  async activity(
    @Param('id', ParseIntPipe) id: number,
    @Query() { page, limit }: McpActivityQueryDto,
  ) {
    const { data, total } = await this.connections.activityOf(id, page, limit);
    return this.response.paginated(data, total, page, limit);
  }
}
