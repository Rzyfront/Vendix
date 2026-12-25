import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { DomainConfigService } from '@common/config/domain.config';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { MCP_PLATFORM_SETTINGS_KEY } from '../mcp.constants';

export interface McpSwitches {
  /** Interruptor general de Vendix; nace apagado. */
  platform_enabled: boolean;
  /** Lo enciende la tienda; nace apagado. */
  enabled: boolean;
  /** Lo apaga Vendix solo para esta tienda. */
  blocked: boolean;
  /** La tienda deja que una IA proponga cambios; nace apagado. */
  changes_enabled: boolean;
}

export const isMcpOpen = (s: McpSwitches): boolean =>
  s.platform_enabled && s.enabled && !s.blocked;

/** Los tres interruptores. Se leen de la base en cada petición, sin caché. */
@Injectable()
export class McpSettingsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Única dirección que se pega en el programa de IA. */
  static endpoint(): string {
    return `https://api.${DomainConfigService.getBaseDomain()}/api/mcp`;
  }

  async switches(store_id: number): Promise<McpSwitches> {
    const [platform_enabled, row] = await Promise.all([
      this.platformEnabled(),
      this.prisma.store_mcp_settings.findUnique({
        where: { store_id },
        select: { enabled: true, blocked: true, changes_enabled: true },
      }),
    ]);
    return {
      platform_enabled,
      enabled: row?.enabled ?? false,
      blocked: row?.blocked ?? false,
      changes_enabled: row?.changes_enabled ?? false,
    };
  }

  /** Sin búsqueda, solo las que la encendieron o están bloqueadas. */
  async listStores(page: number, limit: number, search = '') {
    const name = search.trim();
    const where: Prisma.storesWhereInput = name
      ? { name: { contains: name, mode: 'insensitive' } }
      : {
          store_mcp_settings: { is: { OR: [{ enabled: true }, { blocked: true }] } },
        };
    const [total, rows] = await Promise.all([
      this.prisma.stores.count({ where }),
      this.prisma.stores.findMany({
        where,
        orderBy: { id: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          name: true,
          organizations: { select: { name: true } },
          store_mcp_settings: { select: { enabled: true, blocked: true } },
        },
      }),
    ]);
    return {
      total,
      data: rows.map((row) => ({
        store_id: row.id,
        name: row.name,
        /** Dos organizaciones pueden tener tiendas con el mismo nombre. */
        organization_name: row.organizations.name,
        enabled: row.store_mcp_settings?.enabled ?? false,
        blocked: row.store_mcp_settings?.blocked ?? false,
      })),
    };
  }

  async platformEnabled(): Promise<boolean> {
    const row = await this.prisma.platform_settings.findUnique({
      where: { key: MCP_PLATFORM_SETTINGS_KEY },
      select: { value: true },
    });
    const value = row?.value as { enabled?: unknown } | null | undefined;
    return value?.enabled === true;
  }

  async setEnabled(
    owner: { store_id: number; organization_id: number; user_id: number },
    enabled: boolean,
  ): Promise<McpSwitches> {
    const before = await this.switches(owner.store_id);
    await this.saveStore(owner.store_id, { enabled }, owner.user_id);
    await this.audit.log({
      userId: owner.user_id,
      storeId: owner.store_id,
      organizationId: owner.organization_id,
      action: 'MCP_SETTINGS_UPDATED',
      resource: AuditResource.SETTINGS,
      resourceId: owner.store_id,
      oldValues: { enabled: before.enabled },
      newValues: { enabled },
    });
    return this.switches(owner.store_id);
  }

  /** Apagarlo también frena los cambios que esperan aprobación. */
  async setChangesEnabled(
    owner: { store_id: number; organization_id: number; user_id: number },
    changes_enabled: boolean,
  ): Promise<void> {
    await this.saveStore(owner.store_id, { changes_enabled }, owner.user_id);
    await this.audit.log({
      userId: owner.user_id,
      storeId: owner.store_id,
      organizationId: owner.organization_id,
      action: 'MCP_CHANGES_SETTING_UPDATED',
      resource: AuditResource.SETTINGS,
      resourceId: owner.store_id,
      newValues: { changes_enabled },
    });
  }

  async setBlocked(store_id: number, blocked: boolean, user_id: number | null) {
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { id: true },
    });
    if (!store) {
      throw new VendixHttpException(
        ErrorCodes.STORE_FIND_001,
        'Esa tienda no existe.',
      );
    }
    await this.saveStore(store_id, { blocked }, user_id);
    await this.audit.log({
      userId: user_id ?? undefined,
      storeId: store_id,
      action: 'MCP_STORE_BLOCK_UPDATED',
      resource: AuditResource.SETTINGS,
      resourceId: store_id,
      newValues: { blocked },
    });
    return this.switches(store_id);
  }

  async setPlatformEnabled(enabled: boolean, user_id: number | null) {
    const value = { enabled, updated_by_user_id: user_id };
    await this.prisma.platform_settings.upsert({
      where: { key: MCP_PLATFORM_SETTINGS_KEY },
      create: {
        key: MCP_PLATFORM_SETTINGS_KEY,
        value,
        description: 'Interruptor general de las conexiones con IA externas',
      },
      update: { value, updated_at: new Date() },
    });
    await this.audit.log({
      userId: user_id ?? undefined,
      action: 'MCP_PLATFORM_UPDATED',
      resource: AuditResource.SETTINGS,
      newValues: { enabled },
    });
    return { enabled };
  }

  private async saveStore(
    store_id: number,
    data: Partial<Omit<McpSwitches, 'platform_enabled'>>,
    updated_by: number | null,
  ): Promise<void> {
    await this.prisma.store_mcp_settings.upsert({
      where: { store_id },
      create: { store_id, ...data, updated_by },
      update: { ...data, updated_by },
    });
  }
}
