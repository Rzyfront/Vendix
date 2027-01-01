import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { ResponseModule } from '@common/responses/response.module';
import { EmailModule } from '../../../email/email.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ApiKeysModule } from '../integrations/api-keys/api-keys.module';
import { VendixWhatsappModule } from '../../../vendix-whatsapp/vendix-whatsapp.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { NoticeSilenceModule } from '../notifications/silence/notice-silence.module';
import { OrdersModule } from '../orders/orders.module';
import { SettingsModule } from '../settings/settings.module';
import { WithholdingTaxModule } from '../withholding-tax/withholding-tax.module';
import { McpActivityService } from './activity/mcp-activity.service';
import { McpPrincipalService } from './auth/mcp-principal.service';
import { McpChangeNoticesService } from './changes/mcp-change-notices.service';
import { McpChangesController } from './changes/mcp-changes.controller';
import { McpChangesService } from './changes/mcp-changes.service';
import { McpConfigService } from './config/mcp-config.service';
import { McpPanelService } from './config/mcp-panel.service';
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
 * QUI-1385 — una IA externa consulta la tienda con la llave o el inicio de
 * sesión de una persona, y propone cambios que esa persona aprueba.
 * `AIEngineModule` (catálogo), Redis, auditoría y suscripciones son globales.
 */
@Module({
  imports: [
    DiscoveryModule,
    PrismaModule,
    ResponseModule,
    EmailModule,
    ApiKeysModule,
    NotificationsModule,
    NoticeSilenceModule,
    OrdersModule,
    SettingsModule,
    WithholdingTaxModule,
    VendixWhatsappModule,
  ],
  controllers: [
    McpController,
    McpChangesController,
    McpConnectionsController,
    McpAdminController,
    McpAuthorizationController,
  ],
  providers: [
    McpPrincipalService,
    McpToolsService,
    McpPanelService,
    McpConfigService,
    McpLimitsService,
    McpActivityService,
    McpSettingsService,
    McpConnectionsService,
    McpChangesService,
    McpChangeNoticesService,
    McpOauthStore,
    McpOauthService,
    McpAuthorizationService,
  ],
  // El WhatsApp de Vendix también responde estos cambios.
  exports: [McpChangesService],
})
export class McpModule {}
