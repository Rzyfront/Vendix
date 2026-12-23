import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  AgentQuotaService,
  type StoreVoiceUsage,
} from '../../../store/subscriptions/services/agent-quota.service';
import { SubscriptionQueryDto } from '../dto';

@Injectable()
export class ActiveSubscriptionsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    @Optional() private readonly agentQuota?: AgentQuotaService,
  ) {}

  async findAll(query: SubscriptionQueryDto) {
    const {
      page = 1,
      limit = 10,
      state,
      status,
      billing_cycle,
      plan_id,
      store_id,
      organization_id,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
    } = query;

    const skip = (page - 1) * Number(limit);
    const where: Prisma.store_subscriptionsWhereInput = {};

    const resolvedState = state || status;
    if (resolvedState) {
      if (resolvedState === 'grace') {
        where.state = { in: ['grace_soft', 'grace_hard'] };
      } else if (resolvedState === 'suspended') {
        where.state = { in: ['suspended', 'blocked'] };
      } else {
        where.state = resolvedState as any;
      }
    }

    if (plan_id) where.plan_id = plan_id;
    if (store_id) where.store_id = store_id;

    if (billing_cycle) {
      const cycle = billing_cycle === 'biannual' ? 'semiannual' : billing_cycle;
      where.plan = {
        ...((where.plan as any) || {}),
        billing_cycle: cycle as any,
      };
    }

    if (organization_id) {
      where.store = { organization_id };
    }

    if (search) {
      where.store = {
        ...((where.store as any) || {}),
        name: { contains: search, mode: 'insensitive' },
      };
    }

    const [data, total] = await Promise.all([
      this.prisma.store_subscriptions.findMany({
        where,
        skip,
        take: Number(limit),
        orderBy: { [sort_by]: sort_order },
        include: {
          plan: {
            select: { id: true, code: true, name: true, plan_type: true, billing_cycle: true },
          },
          store: {
            select: {
              id: true,
              name: true,
              organization_id: true,
              organizations: { select: { id: true, name: true } },
            },
          },
          promotional_plan: { select: { id: true, code: true, name: true } },
          partner_override: {
            select: { id: true, custom_name: true, margin_pct: true },
          },
        },
      }),
      this.prisma.store_subscriptions.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    };
  }

  async findOne(id: number) {
    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { id },
      include: {
        plan: true,
        store: {
          select: {
            id: true,
            name: true,
            organization_id: true,
            organizations: { select: { id: true, name: true } },
          },
        },
        promotional_plan: { select: { id: true, code: true, name: true } },
        partner_override: true,
        invoices: {
          take: 5,
          orderBy: { created_at: 'desc' },
          select: {
            id: true,
            invoice_number: true,
            state: true,
            total: true,
            due_at: true,
          },
        },
      },
    });

    if (!sub) {
      throw new VendixHttpException(ErrorCodes.SUBSCRIPTION_001);
    }

    let voice_usage: StoreVoiceUsage | null = null;
    if (this.agentQuota && sub.store_id) {
      try {
        voice_usage = await this.agentQuota.getStoreVoiceUsage(sub.store_id);
      } catch {
        voice_usage = null;
      }
    }

    return voice_usage ? { ...sub, voice_usage } : sub;
  }
}
