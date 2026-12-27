import { Injectable } from '@nestjs/common';
import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import {
  AuditAction,
  AuditResource,
} from '../../../common/audit/audit.service';
import {
  localInstantFilter,
  resolveOrganizationTimezoneOrDefault,
} from '@common/utils/store-timezone.util';
import { RequestContextService } from '@common/context/request-context.service';
import { redactAuditRows } from '../../../common/audit/audit-redaction.util';

@Injectable()
export class OrganizationAuditService {
  constructor(private readonly prismaService: OrganizationPrismaService) {}

  /** Día (y hora) locales de la organización, con el último día completo. */
  private async createdAtRange(from?: string, to?: string) {
    const tz = await resolveOrganizationTimezoneOrDefault(
      this.prismaService,
      RequestContextService.getContext()?.organization_id,
    );
    return localInstantFilter(from, to, tz);
  }

  /**
   * Obtiene logs de auditoría con filtros
   * Nota: El filtrado por organización se aplica automáticamente por OrganizationPrismaService
   */
  async getAuditLogs(filters?: {
    user_id?: number;
    store_id?: number;
    action?: AuditAction;
    resource?: AuditResource;
    resource_id?: number;
    from_date?: string;
    to_date?: string;
    limit?: number;
    offset?: number;
  }) {
    const where: any = {};

    if (filters?.user_id) where.user_id = filters.user_id;
    if (filters?.store_id) where.store_id = filters.store_id;
    if (filters?.action) where.action = filters.action;
    if (filters?.resource) where.resource = filters.resource;
    if (filters?.resource_id) where.resource_id = filters.resource_id;

    if (filters?.from_date || filters?.to_date) {
      where.created_at = await this.createdAtRange(
        filters.from_date,
        filters.to_date,
      );
    }

    const [data, total] = await Promise.all([
      this.prismaService.audit_logs.findMany({
        where,
        include: {
          users: {
            select: {
              id: true,
              email: true,
              first_name: true,
              last_name: true,
            },
          },
          stores: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },
        },
        orderBy: { created_at: 'desc' },
        take: filters?.limit || 50,
        skip: filters?.offset || 0,
      }),
      this.prismaService.audit_logs.count({ where }),
    ]);

    return { data: redactAuditRows<(typeof data)[number]>(data), total };
  }

  /**
   * Obtiene todos los logs para exportar (sin paginación)
   */
  async getAuditLogsForExport(filters?: {
    user_id?: number;
    store_id?: number;
    action?: AuditAction;
    resource?: AuditResource;
    resource_id?: number;
    from_date?: string;
    to_date?: string;
  }) {
    const where: any = {};

    if (filters?.user_id) where.user_id = filters.user_id;
    if (filters?.store_id) where.store_id = filters.store_id;
    if (filters?.action) where.action = filters.action;
    if (filters?.resource) where.resource = filters.resource;
    if (filters?.resource_id) where.resource_id = filters.resource_id;

    if (filters?.from_date || filters?.to_date) {
      where.created_at = await this.createdAtRange(
        filters.from_date,
        filters.to_date,
      );
    }

    const rows = await this.prismaService.audit_logs.findMany({
      where,
      include: {
        users: {
          select: {
            first_name: true,
            last_name: true,
            email: true,
          },
        },
        stores: {
          select: {
            name: true,
            slug: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
    });
    return redactAuditRows<(typeof rows)[number]>(rows);
  }

  /**
   * Obtiene estadísticas de auditoría
   */
  async getAuditStats(fromDate?: string, toDate?: string) {
    const where: any = {};

    if (fromDate || toDate) {
      where.created_at = await this.createdAtRange(fromDate, toDate);
    }

    // OrganizationPrismaService automatically scopes these queries
    const [totalLogs, logsByAction, logsByResource, logsByActionAndResource] =
      await Promise.all([
        this.prismaService.audit_logs.count({ where }),
        this.prismaService.audit_logs.groupBy({
          by: ['action'],
          where,
          _count: { id: true },
        }),
        this.prismaService.audit_logs.groupBy({
          by: ['resource'],
          where,
          _count: { id: true },
        }),
        // Agrupación cruzada acción-recurso para filtrar cambios reales
        this.prismaService.audit_logs.groupBy({
          by: ['action', 'resource'],
          where,
          _count: { id: true },
        }),
      ]);

    // Convertir a la estructura que espera el frontend
    const logsByActionFormatted: Record<string, number> = {};
    logsByAction.forEach((item) => {
      logsByActionFormatted[item.action] = item._count.id;
    });

    const logsByResourceFormatted: Record<string, number> = {};
    logsByResource.forEach((item) => {
      logsByResourceFormatted[item.resource] = item._count.id;
    });

    // Crear mapa combinado para cálculos específicos en frontend
    // Formato: { "CREATE_users": 5, "UPDATE_users": 2, "VIEW_users": 10, ... }
    const logsByActionAndResourceFormatted: Record<string, number> = {};
    logsByActionAndResource.forEach((item) => {
      const key = `${item.action}_${item.resource}`;
      logsByActionAndResourceFormatted[key] = item._count.id;
    });

    return {
      total_logs: totalLogs,
      logs_by_action: logsByActionFormatted,
      logs_by_resource: logsByResourceFormatted,
      logs_by_action_and_resource: logsByActionAndResourceFormatted,
    };
  }
}
