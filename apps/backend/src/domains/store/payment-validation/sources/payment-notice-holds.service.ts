import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { supportedBank } from '../payment-validation.types';
import type { PaymentNoticeOutcome } from '../inbound/payment-notice.types';
import { LoadedPayment, PaymentMatchingService, lastDigits } from '../services/payment-matching.service';
import { amountMatches, noticeBankAgrees, withinWindow } from '../services/payment-scoring';
import { onlyAccountOfBank } from '../services/recipient-account.util';
import { accountsVisibleTo, manageableStores } from './notice-source.access';
import { contentHash, findTwin, NoticeData, saveNotice } from './notice-copies';
import { isListed, sourceAccounts, SOURCE_RELATIONS, storeSources, StoreSource, toStoreSource } from './notice-source.store';

export type HoldReason = 'no_sale' | 'several_stores' | 'unreadable';

/** Lo que se guarda para poder registrar el aviso en la tienda elegida. */
interface HeldNotice extends Omit<NoticeData, 'occurred_at' | 'raw_expires_at' | 'received_at'> {
  occurred_at: string | null;
  raw_expires_at: string | null;
  received_at: string;
  base_hash: string;
  recipient_proven: boolean;
}

interface HoldRow {
  id: number;
  source_id: number;
  status: string;
  reason: string;
  candidate_store_ids: number[];
  received_at: Date;
  notice: unknown;
}

interface Delivery {
  source: StoreSource;
  data: NoticeData;
  baseHash: string;
  recipientProven: boolean;
}

/** Lo que cada tienda sabe de un aviso. */
interface StoreAnswer {
  store_id: number;
  /** El dinero llegó a una cuenta que esta tienda ve. */
  owns_account: boolean;
  /** Tiene una venta pendiente por ese valor. */
  has_sale: boolean;
  /** El mismo pago ya le llegó por otro correo. */
  has_twin: boolean;
  last4: string | null;
}

/** Una venta registrada un rato después del aviso todavía dice de qué tienda es. */
export const HOLD_RETRY_MINUTES = 60;

const inStore = <T>(storeId: number, organizationId: number, fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(
    { store_id: storeId, organization_id: organizationId, is_super_admin: false, is_owner: false },
    fn,
  );

/**
 * QUI-1467 — un correo de la organización sirve a varias tiendas y el aviso no
 * dice de cuál es la venta. Va a la única dueña de la cuenta o, si la comparten,
 * a la única con una venta pendiente por ese valor. Con duda no lo recibe
 * ninguna: queda aquí hasta que una persona elige. Nunca se copia a varias.
 */
@Injectable()
export class PaymentNoticeHoldsService {
  private readonly logger = new Logger(PaymentNoticeHoldsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly audit: AuditService,
  ) {}

  // ==================== Entrega ====================

  /** ¿Ese correo ya entregó este mensaje, a cualquiera de sus tiendas o a la espera? */
  async alreadySeen(sourceId: number, key: { ses_message_id: string } | { content_hash: string }): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const where = { source_id: sourceId, ...key };
    return (
      !!(await db.bank_payment_notices.findFirst({ where, select: { id: true } })) ||
      !!(await db.payment_notice_holds.findFirst({ where, select: { id: true } }))
    );
  }

  async deliver(delivery: Delivery): Promise<PaymentNoticeOutcome> {
    const { source, data, baseHash } = delivery;
    if (await this.alreadySeen(source.id, { content_hash: contentHash(baseHash, source) })) return { status: 'duplicate' };
    const route = await this.route(delivery);
    if ('store' in route) {
      const id = await this.saveIn(route.store, delivery);
      return { status: 'accepted', notice_id: id, kind: 'notice' };
    }
    const held: HeldNotice = {
      ...data,
      occurred_at: data.occurred_at?.toISOString() ?? null,
      raw_expires_at: data.raw_expires_at?.toISOString() ?? null,
      received_at: data.received_at.toISOString(),
      base_hash: baseHash,
      recipient_proven: delivery.recipientProven,
    };
    await this.prisma.withoutScope().payment_notice_holds.create({
      data: {
        organization_id: source.organization_id,
        source_id: source.id,
        reason: route.reason,
        candidate_store_ids: route.candidates,
        occurred_at: data.occurred_at,
        received_at: data.received_at,
        notice: held as never,
        ses_message_id: data.ses_message_id,
        content_hash: contentHash(baseHash, source),
      },
    });
    return { status: 'accepted', notice_id: null, kind: 'notice' };
  }

  private async route(delivery: Delivery): Promise<{ store: StoreAnswer } | { reason: HoldReason; candidates: number[] }> {
    const { source, data } = delivery;
    const answers: StoreAnswer[] = [];
    for (const storeId of source.store_ids) {
      answers.push(await inStore(storeId, source.organization_id, () => this.ask(storeId, delivery)));
    }
    const twin = answers.filter((answer) => answer.has_twin);
    if (twin.length === 1) return { store: twin[0] };
    if (data.amount == null || !data.occurred_at) return { reason: 'unreadable', candidates: source.store_ids };
    const owners = answers.filter((answer) => answer.owns_account);
    if (owners.length === 1) return this.ifOn(owners[0], 'no_sale');
    const candidates = owners.length ? owners : answers;
    const selling = candidates.filter((answer) => answer.has_sale);
    if (selling.length === 1) return this.ifOn(selling[0], 'no_sale');
    return {
      reason: selling.length ? 'several_stores' : 'no_sale',
      candidates: (selling.length ? selling : candidates).map((answer) => answer.store_id),
    };
  }

  /** Una tienda con el asistente apagado no recibe avisos: queda a la espera. */
  private async ifOn(
    answer: StoreAnswer,
    reason: HoldReason,
  ): Promise<{ store: StoreAnswer } | { reason: HoldReason; candidates: number[] }> {
    return (await this.isOn(answer.store_id)) ? { store: answer } : { reason, candidates: [answer.store_id] };
  }

  private async isOn(storeId: number): Promise<boolean> {
    return !!(await this.prisma.withoutScope().payment_assistant_settings.findFirst({
      where: { store_id: storeId, enabled: true, notices_email_enabled: true },
      select: { id: true },
    }));
  }

  /** Corre con el contexto de esa tienda. */
  private async ask(storeId: number, { source, data, baseHash, recipientProven }: Delivery): Promise<StoreAnswer> {
    const sources = await storeSources(this.prisma, storeId);
    const last4 =
      data.destination_account_last4 ??
      (recipientProven
        ? await onlyAccountOfBank(this.prisma, data.bank, source.account_ids, sourceAccounts(sources, source.id))
        : null);
    const known = { ...data, destination_account_last4: last4 };
    const hashes = [baseHash, ...sources.map((other) => contentHash(baseHash, other))];
    const accounts: Array<{ id: number; account_number: string; bank_name: string; bank_code: string | null }> =
      await this.prisma.bank_accounts.findMany({
        where: accountsVisibleTo(storeId, source.organization_id),
        select: { id: true, account_number: true, bank_name: true, bank_code: true },
      });
    const reached = accounts.filter(
      (account) =>
        !!last4 &&
        lastDigits(account.account_number) === last4 &&
        noticeBankAgrees(data.bank, account.bank_name, account.bank_code) !== false,
    );
    return {
      store_id: storeId,
      last4,
      owns_account: reached.length > 0,
      has_twin: !!(await findTwin(this.prisma, storeId, source, known, hashes)),
      has_sale: await this.hasSale(data, last4 ? new Set(reached.map((account) => account.id)) : null),
    };
  }

  private async hasSale(data: NoticeData, accountIds: Set<number> | null): Promise<boolean> {
    if (data.amount == null || !data.occurred_at) return false;
    const settings = await this.matching.getSettings();
    const pending = await this.matching.loadPendingPayments();
    return pending.some(
      (payment: LoadedPayment) =>
        amountMatches(payment.amount, data.amount as number, settings) &&
        withinWindow(payment, data.occurred_at as Date, settings) &&
        (payment.bank_account_id == null || !accountIds || accountIds.has(payment.bank_account_id)),
    );
  }

  private saveIn(answer: StoreAnswer, { source, data, baseHash }: Delivery, tx?: any): Promise<number> {
    return inStore(answer.store_id, source.organization_id, async () => {
      const sources = await storeSources(this.prisma, answer.store_id);
      const save = async (db: any) => {
        const args = { storeId: answer.store_id, source, sources, baseHash };
        const { id } = await saveNotice(db, { ...args, data: { ...data, destination_account_last4: answer.last4 } });
        await db.payment_assistant_settings.updateMany({
          where: { store_id: answer.store_id },
          data: { last_notice_at: new Date() },
        });
        return id;
      };
      return tx ? save(tx) : this.prisma.$transaction(save);
    });
  }

  // ==================== A la espera ====================

  /** Avisos que esperan tienda, para quien maneja todas las tiendas en duda. */
  async list() {
    const storeId = RequestContextService.getStoreId();
    const mine = new Map((await manageableStores(this.prisma)).map((store) => [store.id, store.name]));
    if (!storeId || !mine.size) return [];
    const rows = await this.prisma.withoutScope().payment_notice_holds.findMany({
      where: {
        organization_id: RequestContextService.getOrganizationId(),
        status: 'pending',
        candidate_store_ids: { has: storeId },
      },
      include: { source: { select: { name: true, email: true } } },
      orderBy: { received_at: 'desc' },
      take: 100,
    });
    return rows
      .filter((row) => row.candidate_store_ids.every((id) => mine.has(id)))
      .map((row) => {
        const notice = row.notice as unknown as HeldNotice;
        return {
          id: row.id,
          reason: row.reason as HoldReason,
          bank_name: supportedBank(notice.bank)?.name ?? null,
          amount: notice.amount,
          occurred_at: notice.occurred_at,
          received_at: row.received_at.toISOString(),
          payer_name: notice.payer_name,
          destination_account_last4: notice.destination_account_last4,
          source: row.source,
          stores: row.candidate_store_ids.map((id) => ({ id, name: mine.get(id) as string })),
        };
      });
  }

  /** La persona dice de qué tienda es. */
  async assign(id: number, storeId: number): Promise<{ notice_id: number; store_id: number }> {
    const hold = await this.findPending(id);
    if (!hold.candidate_store_ids.includes(storeId)) throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_STORES_INVALID);
    if (!(await this.isOn(storeId))) throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_ASSISTANT_OFF);
    const userId = RequestContextService.getUserId() ?? null;
    const delivery = await this.deliveryOf(hold);
    const answer = await inStore(storeId, delivery.source.organization_id, () => this.ask(storeId, delivery));
    const noticeId = await this.resolve(hold.id, answer, delivery, userId);
    await this.log('payment_assistant.held_notice_assigned', hold.id, { store_id: storeId, notice_id: noticeId });
    return { notice_id: noticeId, store_id: storeId };
  }

  /** No es de una venta: deja de preguntar. */
  async discard(id: number): Promise<void> {
    const hold = await this.findPending(id);
    const done = await this.prisma.withoutScope().payment_notice_holds.updateMany({
      where: { id: hold.id, status: 'pending' },
      data: { status: 'discarded', resolved_at: new Date(), resolved_by_user_id: RequestContextService.getUserId() ?? null },
    });
    if (!done.count) throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_NOT_FOUND);
    await this.log('payment_assistant.held_notice_discarded', hold.id, {});
  }

  private async findPending(id: number): Promise<HoldRow> {
    const storeId = RequestContextService.getStoreId();
    const hold = await this.prisma.withoutScope().payment_notice_holds.findFirst({
      where: { id, organization_id: RequestContextService.getOrganizationId(), status: 'pending' },
    });
    const mine = new Set((await manageableStores(this.prisma)).map((store) => store.id));
    if (!hold || !storeId || !hold.candidate_store_ids.includes(storeId) || !hold.candidate_store_ids.every((s) => mine.has(s))) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_NOT_FOUND);
    }
    return hold;
  }

  private async deliveryOf(hold: Pick<HoldRow, 'source_id' | 'notice'>): Promise<Delivery> {
    const row = await this.prisma.withoutScope().payment_notice_sources.findUniqueOrThrow({
      where: { id: hold.source_id },
      include: SOURCE_RELATIONS,
    });
    const { base_hash, recipient_proven, ...notice } = hold.notice as HeldNotice;
    const date = (value: string | null) => (value ? new Date(value) : null);
    return {
      source: toStoreSource(row as never),
      baseHash: base_hash,
      recipientProven: recipient_proven,
      data: {
        ...notice,
        occurred_at: date(notice.occurred_at),
        raw_expires_at: date(notice.raw_expires_at),
        received_at: new Date(notice.received_at),
      },
    };
  }

  /** Reserva la espera y guarda el aviso a la vez: dos personas no lo mandan a dos tiendas. */
  private resolve(holdId: number, answer: StoreAnswer, delivery: Delivery, userId: number | null): Promise<number> {
    return this.prisma.withoutScope().$transaction(async (tx) => {
      const taken = await tx.payment_notice_holds.updateMany({
        where: { id: holdId, status: 'pending' },
        data: { status: 'assigned', resolved_store_id: answer.store_id, resolved_at: new Date(), resolved_by_user_id: userId },
      });
      if (!taken.count) throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_NOT_FOUND);
      const noticeId = await this.saveIn(answer, delivery, tx);
      await tx.payment_notice_holds.update({ where: { id: holdId }, data: { resolved_notice_id: noticeId } });
      return noticeId;
    });
  }

  /**
   * El aviso suele llegar antes de que registren la venta. Durante un rato se
   * vuelve a mirar si una sola tienda la tiene; después, pregunta.
   */
  async retry(): Promise<number> {
    const holds = await this.prisma.withoutScope().payment_notice_holds.findMany({
      where: {
        status: 'pending',
        reason: 'no_sale',
        occurred_at: { gte: new Date(Date.now() - HOLD_RETRY_MINUTES * 60_000) },
      },
      orderBy: { id: 'asc' },
      take: 200,
    });
    let delivered = 0;
    for (const hold of holds) {
      try {
        const delivery = await this.deliveryOf(hold);
        // Pausado o quitado después: ya no se entrega solo.
        if (!isListed(delivery.source) || delivery.source.status === 'paused') continue;
        const route = await this.route(delivery);
        if ('store' in route) {
          await this.resolve(hold.id, route.store, delivery, null);
          delivered += 1;
        } else if (route.reason !== hold.reason) {
          await this.prisma.withoutScope().payment_notice_holds.updateMany({
            where: { id: hold.id, status: 'pending' },
            data: { reason: route.reason, candidate_store_ids: route.candidates },
          });
        }
      } catch (error) {
        this.logger.error(`PAYVAL_HOLD ${hold.id} failed: ${(error as Error)?.message}`);
      }
    }
    return delivered;
  }

  private log(action: string, resourceId: number, metadata: Record<string, unknown>): Promise<unknown> {
    return this.audit.log({
      userId: RequestContextService.getUserId(),
      storeId: RequestContextService.getStoreId(),
      organizationId: RequestContextService.getOrganizationId(),
      action,
      resource: 'payment_notice_holds',
      resourceId,
      metadata,
    });
  }
}
