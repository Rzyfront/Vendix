import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { resolveCrmViewer } from '../shared/crm-access';
import { CrmConversationsService } from '../conversations/crm-conversations.service';
import {
  CreateCrmQuickReplyDto,
  UpdateCrmQuickReplyDto,
} from './dto/crm-quick-replies.dto';
import { normalizeShortcut, renderQuickReply } from './crm-quick-replies.render';
import { NON_PURCHASE_ORDER_STATES } from '../conversations/crm-chat-actions.service';

/**
 * QUI-1218 · Saved answers of the store inbox. Every query goes through
 * `StorePrismaService`, so a reply of another store is simply not found.
 * Rendering reads the conversation through the inbox service, which keeps the
 * assignment rule (a seller only renders on conversations they can see).
 */
@Injectable()
export class CrmQuickRepliesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly conversations: CrmConversationsService,
  ) {}

  async list(onlyActive = false) {
    return this.prisma.crm_quick_replies.findMany({
      where: onlyActive ? { is_active: true } : {},
      // Category then title: the composer groups by category; uncategorized last.
      orderBy: [{ category: 'asc' }, { title: 'asc' }, { id: 'asc' }],
    });
  }

  async create(dto: CreateCrmQuickReplyDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_QUICK_REPLY_001);
    try {
      return await this.prisma.crm_quick_replies.create({
        data: {
          store_id: viewer.store_id,
          title: dto.title.trim(),
          shortcut: normalizeShortcut(dto.shortcut),
          body: dto.body,
          category: dto.category?.trim() || null,
          is_active: dto.is_active ?? true,
        },
      });
    } catch (error) {
      throw this.mapUnique(error);
    }
  }

  async update(id: number, dto: UpdateCrmQuickReplyDto) {
    await this.findOrFail(id);
    try {
      await this.prisma.crm_quick_replies.updateMany({
        where: { id },
        data: {
          ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
          ...(dto.shortcut !== undefined
            ? { shortcut: normalizeShortcut(dto.shortcut) }
            : {}),
          ...(dto.body !== undefined ? { body: dto.body } : {}),
          ...(dto.category !== undefined
            ? { category: dto.category?.trim() || null }
            : {}),
          ...(dto.is_active !== undefined ? { is_active: dto.is_active } : {}),
        },
      });
    } catch (error) {
      throw this.mapUnique(error);
    }
    return this.findOrFail(id);
  }

  async remove(id: number) {
    await this.findOrFail(id);
    await this.prisma.crm_quick_replies.deleteMany({ where: { id } });
    return { id };
  }

  /** Text of the reply with the data of the conversation (S2). */
  async render(id: number, conversationId: number) {
    const reply = await this.findOrFail(id);
    const conversation = await this.conversations.findOne(conversationId);
    const viewer = resolveCrmViewer(ErrorCodes.CRM_QUICK_REPLY_001);
    const customer = conversation.customer;
    const [store, lastOrder] = await Promise.all([
      this.prisma.stores.findFirst({
        where: { id: viewer.store_id },
        select: { name: true },
      }),
      customer
        ? this.prisma.orders.findFirst({
            where: {
              customer_id: customer.id,
              state: { notIn: NON_PURCHASE_ORDER_STATES },
            },
            orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
            select: { order_number: true },
          })
        : Promise.resolve(null),
    ]);
    const customerName = customer
      ? [customer.first_name, customer.last_name]
          .map((part) => part?.trim())
          .filter(Boolean)
          .join(' ')
      : '';
    return {
      id: reply.id,
      body: renderQuickReply(reply.body, {
        cliente: customerName || null,
        tienda: store?.name ?? null,
        ultimo_pedido: lastOrder?.order_number ?? null,
      }),
    };
  }

  private async findOrFail(id: number) {
    const reply = await this.prisma.crm_quick_replies.findFirst({
      where: { id },
    });
    if (!reply) throw new VendixHttpException(ErrorCodes.CRM_QUICK_REPLY_001);
    return reply;
  }

  private mapUnique(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      return new VendixHttpException(ErrorCodes.CRM_QUICK_REPLY_002);
    }
    return error;
  }
}
