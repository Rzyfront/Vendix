import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { EmailModule } from '../../../email/email.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ApiKeysModule } from '../integrations/api-keys/api-keys.module';
import { McpActivityService } from './activity/mcp-activity.service';
import { McpPrincipalService } from './auth/mcp-principal.service';
import { McpConnectionsController } from './connections/mcp-connections.controller';
import { McpConnectionsService } from './connections/mcp-connections.service';
import { McpLimitsService } from './limits/mcp-limits.service';
import { McpToolsService } from './mcp-tools.service';
import { McpController } from './mcp.controller';
import { McpAuthorizationController } from './oauth/mcp-authorization.controller';
import { McpAuthorizationService } from './oauth/mcp-authorization.service';
import { McpOauthService } from './oauth/mcp-oauth.service';
import { McpOauthStore } from './oauth/mcp-oauth.store';
import { McpAdminController } from './settings/mcp-admin.controller';
import { McpSettingsService } from './settings/mcp-settings.service';

/**
 * QUI-1385 — una IA externa consulta la tienda con la llave de una persona.
 * `AIEngineModule` (catálogo), Redis, auditoría y suscripciones son globales.
 */
@Module({
  imports: [PrismaModule, ResponseModule, EmailModule, ApiKeysModule],
  controllers: [
    McpController,
    McpConnectionsController,
    McpAdminController,
    McpAuthorizationController,
  ],
  providers: [
    McpPrincipalService,
    McpToolsService,
    McpLimitsService,
    McpActivityService,
    McpSettingsService,
    McpConnectionsService,
    McpOauthStore,
    McpOauthService,
    McpAuthorizationService,
  ],
})
export class McpModule {}
