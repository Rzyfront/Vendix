import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { SkipSubscriptionGate } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import { McpConnectionsService } from '../connections/mcp-connections.service';
import { UpdateMcpSettingsDto } from '../dto/mcp-connections.dto';
import { MCP_CONNECT_PERMISSION, MCP_MANAGE_PERMISSION } from '../mcp.constants';
import { McpChangesService } from './mcp-changes.service';

/**
 * Cambios que propuso una IA. Solo con la sesión del panel de quien creó la
 * conexión: ni una llave, ni Vex (`NOT_FOR_AGENTS`), ni otra persona.
 */
@Controller('store/integrations/mcp/changes')
@UseGuards(PermissionsGuard)
export class McpChangesController {
  constructor(
    private readonly changes: McpChangesService,
    private readonly connections: McpConnectionsService,
    private readonly response: ResponseService,
  ) {}

  /** Interruptor de la tienda. */
  @Put('settings')
  @Permissions(MCP_MANAGE_PERMISSION)
  async updateSettings(@Body() dto: UpdateMcpSettingsDto) {
    return this.response.updated(
      await this.connections.setChangesEnabled(dto.enabled),
      dto.enabled ? 'Cambios encendidos' : 'Cambios apagados',
    );
  }

  @Get()
  @Permissions(MCP_CONNECT_PERMISSION)
  async list() {
    return this.response.success(await this.changes.list());
  }

  @Get(':id')
  @Permissions(MCP_CONNECT_PERMISSION)
  async get(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.changes.get(id));
  }

  /** El resultado viene en `status`: aprobar tarde no es un error. */
  @Post(':id/approve')
  @HttpCode(200)
  @Permissions(MCP_CONNECT_PERMISSION)
  async approve(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.changes.approve(id));
  }

  /** Descartar siempre se puede, también con el plan vencido. */
  @Post(':id/discard')
  @HttpCode(200)
  @SkipSubscriptionGate()
  @Permissions(MCP_CONNECT_PERMISSION)
  async discard(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.changes.discard(id));
  }
}
