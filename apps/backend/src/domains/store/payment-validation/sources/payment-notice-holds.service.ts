import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { neverSendsAccount, supportedBank } from '../payment-validation.types';
import type { PaymentNoticeOutcome } from '../inbound/payment-notice.types';
import { LoadedPayment, PaymentMatchingService, lastDigits } from '../services/payment-matching.service';
import { hasCollectedWithoutNotice } from '../auto/collected-transfers';
import { amountMatches, amountRangeForNotice, noticeBankAgrees, withinWindow } from '../services/payment-scoring';
import { accountsThatMayReceive, provenLast4 } from '../services/recipient-account.util';
import { accountsVisibleTo, manageableStores } from './notice-source.access';
import {
  canReplaceHeld,
  copiesOf,
  createHold,
  Delivery,
  findOriginal,
  HeldNotice,
  HoldReason,
  joinHeld,
  readHeld,
  replaceHeld,
  settleHeld,
} from './held-copies';
import { lockPayment, NoticeData, saveNotice, sourceHashes } from './notice-copies';
import { isListed, sourceAccounts, SOURCE_RELATIONS, storeSources } from './notice-source.store';

/** Lo que cada tienda sabe de un aviso. */
interface StoreAnswer {
  store_id: number;
  /** El dinero llegó a una cuenta que esta tienda ve. */
  owns_account: boolean;
  /** Tiene una venta pendiente por ese valor. */
  has_sale: boolean;
  /** Sus cuentas donde pudo entrar este dinero. */
  account_ids: number[];
  last4: string | null;
  /** El aviso no dice la cuenta (Nequi) y pudo entrar a una que esta tienda ve. */
  may_own: boolean;
  /** El correo tiene más de una cuenta posible, entre todas sus tiendas. */
  several_accounts: boolean;
}

type Route = { store: StoreAnswer } | { reason: HoldReason; candidates: number[] };

/** Una venta registrada un rato después del aviso todavía dice de qué tienda es. */
export const HOLD_RETRY_MINUTES = 60;

const inStore = <T>(storeId: number, organizationId: number, fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(
    { store_id: storeId, organization_id: organizationId, is_super_admin: false, is_owner: false },
    fn,
  );

/** La cuenta que todas las tiendas que la saben dan por comprobada. */
const onlyKnown = (answers: StoreAnswer[]): string | null => {
  const known = [...new Set(answers.flatMap((answer) => answer.last4 ?? []))];
  return known.length === 1 ? known[0] : null;
};

/** Las tiendas en duda que siguen activas; si ya no queda ninguna, las demás que atiende ese correo. */
function choicesOf(candidates: number[], linked: Array<{ store_id: number }>, active: number[]): number[] {
  const still = candidates.filter((id) => active.includes(id));
  return still.length ? still : linked.map((link) => link.store_id).filter((id) => active.includes(id));
}

/**
 * QUI-1467 — un correo de la organización sirve a varias tiendas y el aviso no
 * dice de cuál es la venta. Va a la única dueña de la cuenta o, si la comparten,
 * a la única con una venta pendiente por ese valor, si ninguna otra ya cobró una
 * transferencia igual sin aviso. Dos tiendas con su propia
 * Nequi en el mismo correo siempre son duda: tener la venta no prueba que el
 * dinero sea de esa tienda. Con duda no lo recibe
 * ninguna: queda aquí hasta que una persona elige. Nunca se copia a varias. Si
 * el mismo pago ya llegó por otro correo de la organización, es su copia.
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
  async alreadySeen(
    sourceId: number,
    key: { ses_message_id: string } | { content_hash: { in: string[] } },
    db: Pick<ReturnType<StorePrismaService['withoutScope']>, 'bank_payment_notices' | 'payment_notice_holds'> = this.prisma.withoutScope(),
  ): Promise<boolean> {
    const where = { source_id: sourceId, ...key };
    return (
      !!(await db.bank_payment_notices.findFirst({ where, select: { id: true } })) ||
      !!(await db.payment_notice_holds.findFirst({ where, select: { id: true } }))
    );
  }

  async deliver(delivery: Delivery): Promise<PaymentNoticeOutcome> {
    const { source, data, baseHash } = delivery;
    const key = { content_hash: { in: sourceHashes(baseHash, source.id) } };
    if (await this.alreadySeen(source.id, key)) return { status: 'duplicate' };
    const answers = await this.askAll(delivery);
    const route = await this.route(delivery, answers);
    const known = { ...data, destination_account_last4: onlyKnown(answers) };
    const noticeId = await this.prisma.withoutScope().$transaction(async (tx) => {
      await lockPayment(tx, source.organization_id, data, baseHash);
      // Otra entrega del mismo mensaje pudo terminar mientras esta esperaba el candado.
      if (await this.alreadySeen(source.id, key, tx)) return 'duplicate' as const;
      const { notice: twin, held } = await findOriginal(tx, source, known, baseHash);
      if (held && !canReplaceHeld(held, data)) {
        await joinHeld(tx, delivery, held);
        return null;
      }
      // Es copia (o la auténtica) de uno que ya tiene tienda: se registra ahí si el correo la atiende.
      const same = twin && answers.find((answer) => answer.store_id === twin.store_id);
      const isCopy = !!twin && (twin.status !== 'untrusted' || data.status === 'untrusted');
      const store = same ?? (isCopy ? (answers.find((answer) => answer.owns_account) ?? answers[0]) : null) ?? ('store' in route ? route.store : null);
      if (store) {
        const saved = await this.saveIn(store, delivery, tx);
        if (held) await settleHeld(tx, [held, ...held.copies], saved.original_id, store.store_id);
        return saved.id;
      }
      const holdId = await createHold(tx, delivery, route as Exclude<Route, { store: StoreAnswer }>);
      if (held) await replaceHeld(tx, held, holdId);
      return null;
    }, { timeout: 20_000 });
    if (noticeId === 'duplicate') return { status: 'duplicate' };
    return { status: 'accepted', notice_id: noticeId, kind: 'notice' };
  }

  private async askAll(delivery: Delivery): Promise<StoreAnswer[]> {
    const { source } = delivery;
    const answers: StoreAnswer[] = [];
    for (const storeId of source.store_ids) {
      answers.push(await inStore(storeId, source.organization_id, () => this.ask(storeId, delivery)));
    }
    return answers;
  }

  private async route(delivery: Delivery, answers: StoreAnswer[]): Promise<Route> {
    const { source, data } = delivery;
    if (data.amount == null || !data.occurred_at) return { reason: 'unreadable', candidates: source.store_ids };
    const owners = answers.filter((answer) => answer.owns_account);
    if (owners.length === 1) return this.ifOn(owners[0], 'no_sale');
    const possible = answers.filter((answer) => answer.may_own);
    // La otra tienda puede no haber registrado su venta todavía: aquí la venta no decide.
    if (!owners.length && possible.length > 1 && possible.some((answer) => answer.several_accounts)) {
      return { reason: 'several_accounts', candidates: possible.map((answer) => answer.store_id) };
    }
    const candidates = owners.length ? owners : possible.length ? possible : answers;
    if (!candidates.some((answer) => answer.has_sale)) {
      return { reason: 'no_sale', candidates: candidates.map((answer) => answer.store_id) };
    }
    // La que ya cobró una transferencia igual también está en duda: el aviso puede ser de esa venta.
    const doubtful: StoreAnswer[] = [];
    for (const answer of candidates) {
      if (answer.has_sale || (await this.hasCollected(answer, delivery))) doubtful.push(answer);
    }
    if (doubtful.length === 1) return this.ifOn(doubtful[0], 'no_sale');
    return { reason: 'several_stores', candidates: doubtful.map((answer) => answer.store_id) };
  }

  private hasCollected({ store_id, account_ids }: StoreAnswer, { source, data }: Delivery): Promise<boolean> {
    return inStore(store_id, source.organization_id, async () => {
      const settings = await this.matching.getSettings();
      const range = amountRangeForNotice(data.amount as number, settings);
      return hasCollectedWithoutNotice(this.prisma, store_id, account_ids, data.occurred_at as Date, range, settings);
    });
  }

  /** Una tienda con el asistente apagado no recibe avisos: queda a la espera. */
  private async ifOn(answer: StoreAnswer, reason: HoldReason): Promise<Route> {
    return (await this.isOn(answer.store_id)) ? { store: answer } : { reason, candidates: [answer.store_id] };
  }

  private async isOn(storeId: number): Promise<boolean> {
    return !!(await this.prisma.withoutScope().payment_assistant_settings.findFirst({
      where: { store_id: storeId, enabled: true, notices_email_enabled: true },
      select: { id: true },
    }));
  }

  /** Corre con el contexto de esa tienda. */
  private async ask(storeId: number, { source, data, recipientProven }: Delivery): Promise<StoreAnswer> {
    const mail =
      !data.destination_account_last4 && neverSendsAccount(data.bank)
        ? await sourceAccounts(this.prisma, await storeSources(this.prisma, storeId), source.id)
        : undefined;
    const possible = mail ? await accountsThatMayReceive(this.prisma, data.bank, mail) : [];
    const last4 = data.destination_account_last4 ?? (recipientProven ? provenLast4(possible, source.account_ids, mail) : null);
    const accounts: Array<{ id: number; account_number: string; bank_name: string; bank_code: string | null }> =
      await this.prisma.bank_accounts.findMany({
        where: accountsVisibleTo(storeId, source.organization_id),
        select: { id: true, account_number: true, bank_name: true, bank_code: true },
      });
    const ofBank = accounts.filter((account) => noticeBankAgrees(data.bank, account.bank_name, account.bank_code) !== false);
    const reached = last4 ? ofBank.filter((account) => lastDigits(account.account_number) === last4) : [];
    // Sin saber la cuenta, una venta a otro banco tampoco es de este aviso.
    const saleAccounts = (last4 ? reached : ofBank).map((account) => account.id);
    return {
      store_id: storeId,
      last4,
      owns_account: reached.length > 0,
      has_sale: await this.hasSale(data, new Set(saleAccounts)),
      account_ids: saleAccounts,
      may_own: accounts.some((account) => possible.some((each) => each.id === account.id)),
      several_accounts: possible.length > 1,
    };
  }

  private async hasSale(data: NoticeData, accountIds: Set<number>): Promise<boolean> {
    if (data.amount == null || !data.occurred_at) return false;
    const settings = await this.matching.getSettings();
    const pending = await this.matching.loadPendingPayments();
    return pending.some(
      (payment: LoadedPayment) =>
        amountMatches(payment.amount, data.amount as number, settings) &&
        withinWindow(payment, data.occurred_at as Date, settings) &&
        (payment.bank_account_id == null || accountIds.has(payment.bank_account_id)),
    );
  }

  /** `tx` va sin alcance de tienda: cada consulta dice la suya. */
  private async saveIn(answer: StoreAnswer, { source, data, baseHash }: Delivery, tx: any) {
    const known = { ...data, destination_account_last4: answer.last4 };
    const saved = await saveNotice(tx, { storeId: answer.store_id, source, baseHash, data: known });
    await tx.payment_assistant_settings.updateMany({
      where: { store_id: answer.store_id },
      data: { last_notice_at: new Date() },
    });
    return saved;
  }

  // ==================== A la espera ====================

  /** Avisos que esperan tienda, para quien maneja todas las tiendas en duda. */
  async list() {
    const storeId = RequestContextService.getStoreId();
    const mine = new Map((await manageableStores(this.prisma)).map((store) => [store.id, store.name]));
    if (!storeId || !mine.size) return [];
    const active = await this.activeStoreIds();
    const rows = await this.prisma.withoutScope().payment_notice_holds.findMany({
      where: {
        organization_id: RequestContextService.getOrganizationId(),
        status: 'pending',
        OR: [
          { candidate_store_ids: { has: storeId } },
          // Todas las que estaban en duda se desactivaron: pregunta a las que siguen.
          { source: { stores: { some: { store_id: storeId } } }, NOT: { candidate_store_ids: { hasSome: active } } },
        ],
      },
      include: { source: { select: { name: true, email: true, ...SOURCE_RELATIONS } } },
      orderBy: { received_at: 'desc' },
      take: 100,
    });
    return rows
      .map((row) => ({ ...row, choices: choicesOf(row.candidate_store_ids, row.source.stores, active) }))
      .filter((row) => row.choices.includes(storeId) && row.choices.every((id) => mine.has(id)))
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
          /** `false`: no se pudo comprobar que sea un aviso auténtico. */
          trusted: notice.status === 'unassigned',
          source: { name: row.source.name, email: row.source.email },
          stores: row.choices.map((id) => ({ id, name: mine.get(id) as string })),
        };
      });
  }

  private async activeStoreIds(): Promise<number[]> {
    const stores = await this.prisma.stores.findMany({
      where: { organization_id: RequestContextService.getOrganizationId(), is_active: true },
      select: { id: true },
    });
    return stores.map((store) => store.id);
  }

  /** La persona dice de qué tienda es. */
  async assign(id: number, storeId: number): Promise<{ notice_id: number; store_id: number }> {
    const hold = await this.findPending(id);
    if (!hold.choices.includes(storeId)) throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_STORES_INVALID);
    if (!(await this.isOn(storeId))) throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_ASSISTANT_OFF);
    const userId = RequestContextService.getUserId() ?? null;
    const { delivery } = await readHeld(this.prisma.withoutScope(), hold.id);
    const answer = await inStore(storeId, delivery.source.organization_id, () => this.ask(storeId, delivery));
    const noticeId = await this.resolve(hold.id, answer, delivery, userId);
    await this.log('payment_assistant.held_notice_assigned', hold.id, { store_id: storeId, notice_id: noticeId });
    return { notice_id: noticeId, store_id: storeId };
  }

  /** No es de una venta: deja de preguntar. */
  async discard(id: number): Promise<void> {
    const hold = await this.findPending(id);
    const { delivery } = await readHeld(this.prisma.withoutScope(), hold.id);
    const done = await this.prisma.withoutScope().$transaction(async (tx) => {
      await lockPayment(tx, delivery.source.organization_id, delivery.data, delivery.baseHash);
      return tx.payment_notice_holds.updateMany({
        where: { id: hold.id, status: 'pending' },
        data: { status: 'discarded', resolved_at: new Date(), resolved_by_user_id: RequestContextService.getUserId() ?? null },
      });
    });
    if (!done.count) throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_NOT_FOUND);
    await this.log('payment_assistant.held_notice_discarded', hold.id, {});
  }

  private async findPending(id: number): Promise<{ id: number; choices: number[] }> {
    const storeId = RequestContextService.getStoreId();
    const hold = await this.prisma.withoutScope().payment_notice_holds.findFirst({
      where: { id, organization_id: RequestContextService.getOrganizationId(), status: 'pending' },
      include: { source: { select: SOURCE_RELATIONS } },
    });
    const mine = new Set((await manageableStores(this.prisma)).map((store) => store.id));
    const choices = hold ? choicesOf(hold.candidate_store_ids, hold.source.stores, await this.activeStoreIds()) : [];
    if (!hold || !storeId || !choices.includes(storeId) || !choices.every((s) => mine.has(s))) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_NOT_FOUND);
    }
    return { id: hold.id, choices };
  }

  /** Reserva la espera y guarda el aviso a la vez: dos personas no lo mandan a dos tiendas. */
  private resolve(holdId: number, answer: StoreAnswer, delivery: Delivery, userId: number | null): Promise<number> {
    const { source, data, baseHash } = delivery;
    return this.prisma.withoutScope().$transaction(async (tx) => {
      // Primero el candado, como al recibir: así nadie espera al otro.
      await lockPayment(tx, source.organization_id, data, baseHash);
      const taken = await tx.payment_notice_holds.updateMany({
        where: { id: holdId, status: 'pending' },
        data: { status: 'assigned', resolved_store_id: answer.store_id, resolved_at: new Date(), resolved_by_user_id: userId },
      });
      if (!taken.count) throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_NOT_FOUND);
      const saved = await this.saveIn(answer, delivery, tx);
      await tx.payment_notice_holds.update({ where: { id: holdId }, data: { resolved_notice_id: saved.id } });
      await settleHeld(tx, await copiesOf(tx, source.organization_id, holdId), saved.original_id, answer.store_id);
      return saved.id;
    }, { timeout: 20_000 });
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
        const { delivery } = await readHeld(this.prisma.withoutScope(), hold.id);
        // Pausado o quitado después: ya no se entrega solo.
        if (!isListed(delivery.source) || delivery.source.status === 'paused' || !delivery.source.store_ids.length) continue;
        const route = await this.route(delivery, await this.askAll(delivery));
        if ('store' in route) {
          await this.resolve(hold.id, route.store, delivery, null);
          delivered += 1;
        } else if (route.reason !== hold.reason || String(route.candidates) !== String(hold.candidate_store_ids)) {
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
