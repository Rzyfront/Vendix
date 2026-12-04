import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { FiscalHistoryQueryDto } from '../dto/fiscal-operations.dto';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import {
  projectEventForStore,
  visibilityFragment,
} from './fiscal-store-visibility.util';

interface FiscalAuditResource {
  id?: number;
  organization_id: number;
  store_id?: number | null;
  accounting_entity_id: number;
  status?: string;
}

interface FiscalAuditEventParams {
  event_type: string;
  resource_type: string;
  resource_id?: number | null;
  obligation_id?: number | null;
  declaration_id?: number | null;
  close_session_id?: number | null;
  evidence_id?: number | null;
  previous_status?: string | null;
  new_status?: string | null;
  metadata?: Record<string, unknown>;
}

const POS_UNCOVERED_SALE_EVENT_TYPE = 'pos_sale_without_fiscal_document';

@Injectable()
export class FiscalAuditService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async logEvent(
    context: Pick<
      FiscalOperationsContext,
      'organization_id' | 'store_id' | 'accounting_entity_id'
    >,
    params: FiscalAuditEventParams,
  ) {
    return this.prisma.fiscal_operation_events.create({
      data: this.buildEventData(context, params),
    });
  }

  async logForResource(
    resource: FiscalAuditResource,
    params: FiscalAuditEventParams,
  ) {
    return this.logEvent(
      {
        organization_id: resource.organization_id,
        store_id: resource.store_id ?? null,
        accounting_entity_id: resource.accounting_entity_id,
      },
      {
        ...params,
        resource_id: params.resource_id ?? resource.id,
        new_status: params.new_status ?? resource.status,
      },
    );
  }

  async list(
    contexts: FiscalOperationsContext[],
    query: FiscalHistoryQueryDto,
    storeScope?: { store_id: number },
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    if (contexts.length === 0) return { data: [], total: 0, page, limit };
    const eventsVisibility = visibilityFragment(
      'fiscal_operation_events',
      contexts,
    );
    const where: Prisma.fiscal_operation_eventsWhereInput = {
      AND: [
        this.whereForContexts(contexts),
        // F1-R4: bajo ORGANIZATION, la tienda no ve eventos de otra tienda ni
        // los del NIT fuera de obligaciones, declaraciones y cierres. Vacío
        // (STORE, organización) no agrega nada: salida idéntica (F1-R10).
        ...(Object.keys(eventsVisibility).length > 0 ? [eventsVisibility] : []),
        {
          ...(query.event_type ? { event_type: query.event_type } : {}),
          ...(query.resource_type
            ? { resource_type: query.resource_type }
            : {}),
          ...(query.resource_id ? { resource_id: query.resource_id } : {}),
          ...(query.obligation_id
            ? { obligation_id: query.obligation_id }
            : {}),
          ...(query.declaration_id
            ? { declaration_id: query.declaration_id }
            : {}),
          ...(query.close_session_id
            ? { close_session_id: query.close_session_id }
            : {}),
          ...(query.evidence_id ? { evidence_id: query.evidence_id } : {}),
          ...(!storeScope && query.store_id
            ? { store_id: query.store_id }
            : {}),
          ...(query.accounting_entity_id
            ? { accounting_entity_id: query.accounting_entity_id }
            : {}),
        },
        // Store history keeps shared-entity events (NULL) but never sibling
        // store events. POS uncovered-sale events are always store-owned.
        ...(storeScope
          ? [
              query.event_type === POS_UNCOVERED_SALE_EVENT_TYPE
                ? { store_id: storeScope.store_id }
                : {
                    OR: [{ store_id: storeScope.store_id }, { store_id: null }],
                  },
            ]
          : []),
      ],
    };

    const [data, total] = await Promise.all([
      this.prisma.fiscal_operation_events.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        include: {
          actor_user: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
            },
          },
          accounting_entity: {
            select: {
              id: true,
              legal_name: true,
              name: true,
              tax_id: true,
            },
          },
          store: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this.prisma.fiscal_operation_events.count({ where }),
    ]);

    // F1-R5 / R9: los eventos del NIT llegan a la tienda sin montos.
    return {
      data: data.map((row) => projectEventForStore(row, contexts)),
      total,
      page,
      limit,
    };
  }

  private buildEventData(
    context: Pick<
      FiscalOperationsContext,
      'organization_id' | 'store_id' | 'accounting_entity_id'
    >,
    params: FiscalAuditEventParams,
  ): Prisma.fiscal_operation_eventsUncheckedCreateInput {
    return {
      organization_id: context.organization_id,
      store_id: context.store_id ?? undefined,
      accounting_entity_id: context.accounting_entity_id,
      event_type: params.event_type,
      resource_type: params.resource_type,
      resource_id: params.resource_id ?? undefined,
      obligation_id: params.obligation_id ?? undefined,
      declaration_id: params.declaration_id ?? undefined,
      close_session_id: params.close_session_id ?? undefined,
      evidence_id: params.evidence_id ?? undefined,
      previous_status: params.previous_status ?? undefined,
      new_status: params.new_status ?? undefined,
      actor_user_id: RequestContextService.getUserId(),
      metadata: this.buildMetadata(params.metadata),
    };
  }

  private buildMetadata(
    metadata?: Record<string, unknown>,
  ): Prisma.InputJsonObject {
    const requestId = RequestContextService.getRequestId();
    const compacted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metadata ?? {})) {
      if (value !== undefined) compacted[key] = value;
    }
    if (requestId) compacted.request_id = requestId;
    return JSON.parse(JSON.stringify(compacted)) as Prisma.InputJsonObject;
  }

  private whereForContexts(
    contexts: FiscalOperationsContext[],
  ): Prisma.fiscal_operation_eventsWhereInput {
    if (contexts.length === 1) {
      return {
        organization_id: contexts[0].organization_id,
        accounting_entity_id: contexts[0].accounting_entity_id,
        ...(contexts[0].store_id !== null
          ? { store_id: contexts[0].store_id }
          : {}),
      };
    }

    return {
      organization_id: contexts[0].organization_id,
      accounting_entity_id: {
        in: contexts.map((context) => context.accounting_entity_id),
      },
    };
  }
}
