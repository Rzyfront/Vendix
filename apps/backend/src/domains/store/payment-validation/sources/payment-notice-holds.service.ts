import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { neverSendsAccount, supportedBank } from '../payment-validation.types';
import type { PaymentNoticeOutcome } from '../inbound/payment-notice.types';
import { LoadedPayment, PaymentMatchingService, lastDigits } from '../services/payment-matching.service';
import { hasCollectedWithoutNotice } from '../auto/collected-transfers';
import { amountMatches, amountRangeForNotice, amountTolerance, noticeBankAgrees, withinWindow } from '../services/payment-scoring';
import { accountsThatMayReceive, provenLast4 } from '../services/recipient-account.util';
import { accountsVisibleTo, manageableStores } from './notice-source.access';
import { leavesSaleFree } from './free-sale';
import {
  copiesOf,
  createHold,
  Delivery,
  findOriginal,
  HeldNotice,
  HeldRow,
  HoldReason,
  readHeld,
  regroup,
  rowFor,
  Saved,
  settleHeld,
  votersOf,
} from './held-copies';
import { asCopyOf, isStronger, lockPayment, NoticeData, saveNotice, sourceHashes } from './notice-copies';
import { sourceAccounts, SOURCE_RELATIONS, storeSources } from './notice-source.store';

/** Lo que cada tienda sabe de un aviso. */
interface StoreAnswer {
  store_id: number;
  /** El dinero llegó a una cuenta que esta tienda ve. */
  owns_account: boolean;
  /** Tiene una venta pendiente por ese valor que ninguno de sus avisos cubre ya. */
  has_sale: boolean;
  /** Los avisos usables que se tuvieron en cuenta para decirlo. */
  rivals: { where: Record<string, unknown>; ids: number[] } | null;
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
 * a la única con una venta pendiente por ese valor que no tenga ya su aviso, si
 * ninguna otra cobró una transferencia igual sin aviso. Dos tiendas con su propia
 * Nequi en el mismo correo siempre son duda: tener la venta no prueba que el
 * dinero sea de esa tienda. Con duda no lo recibe
 * ninguna: queda aquí hasta que una persona elige. Nunca se copia a varias. Si
 * el mismo pago ya llegó por otro correo de la organización, es su copia; si ese
 * correo es de otra tienda y nadie lo ha usado, se reparte igual entre las dos.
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
    const saved = await this.prisma.withoutScope().$transaction(async (tx): Promise<Saved | 'duplicate'> => {
      await lockPayment(tx, source.organization_id, data, baseHash);
      // Otra entrega del mismo mensaje pudo terminar mientras esta esperaba el candado.
      if (await this.alreadySeen(source.id, key, tx)) return 'duplicate';
      const original = await findOriginal(tx, source, known, baseHash);
      const grouped = await regroup(tx, delivery, original);
      if (grouped) return grouped;
      const twin = original.notice;
      // Es copia (o la auténtica) de uno que ya tiene tienda: se registra ahí si el correo la atiende.
      const same = twin && answers.find((answer) => answer.store_id === twin.store_id);
      const isCopy = !!twin && !isStronger(data, twin);
      const store = same ?? (isCopy ? (answers.find((answer) => answer.owns_account) ?? answers[0]) : null) ?? ('store' in route ? route.store : null);
      if (store && !twin && (await this.gotAnother(tx, store))) {
        const waiting = { reason: 'no_sale' as const, candidates: answers.map((answer) => answer.store_id) };
        return { id: null, hold_id: await createHold(tx, delivery, waiting) };
      }
      if (store) return { id: (await this.saveIn(store, delivery, tx)).id };
      await createHold(tx, delivery, route as Exclude<Route, { store: StoreAnswer }>);
      return { id: null };
    }, { timeout: 20_000 });
    if (saved === 'duplicate') return { status: 'duplicate' };
    return { status: 'accepted', notice_id: await this.settled(saved), kind: 'notice' };
  }

  /**
   * Reparte lo que quedó en espera al llegar el mismo pago por correos de tiendas
   * distintas. Si falla, el correo ya está guardado y lo repite el barrido.
   */
  async settled({ id, hold_id }: Saved): Promise<number | null> {
    if (hold_id == null) return id;
    try {
      return await this.settle(hold_id);
    } catch (error) {
      this.logger.error(`PAYVAL_HOLD ${hold_id} failed: ${(error as Error)?.message}`);
      return null;
    }
  }

  /** Vuelve a mirar de qué tienda es. Devuelve el aviso si alguna lo recibió. */
  private async settle(holdId: number): Promise<number | null> {
    const hold = await readHeld(this.prisma.withoutScope(), holdId);
    const rows = await this.groupOf(hold);
    // Pausado o quitado después: ya no se entrega solo.
    const voters = await votersOf(this.prisma.withoutScope(), rows.map((row) => row.delivery.source));
    if (!voters.length) return null;
    const answers: StoreAnswer[] = [];
    for (const storeId of voters) answers.push(await this.askIn(storeId, rows));
    // Le llegó por su propio correo y ninguna otra tienda puede reclamarlo.
    const alone = answers.length === 1 && rows.some(({ delivery: { source } }) => source.scope === 'store' && source.store_ids.includes(voters[0]));
    const route = alone ? await this.ifOn(answers[0], 'no_sale') : await this.route(hold.delivery, answers);
    if ('store' in route) return this.resolve(hold.id, route.store, hold.delivery, null, rows);
    if (route.reason === hold.reason && String(route.candidates) === String(hold.candidate_store_ids)) return null;
    await this.prisma.withoutScope().payment_notice_holds.updateMany({
      where: { id: hold.id, status: 'pending' },
      data: { reason: route.reason, candidate_store_ids: route.candidates },
    });
    return null;
  }

  /** El que espera y los mismos pagos que llegaron por otros correos. */
  private async groupOf(hold: HeldRow): Promise<HeldRow[]> {
    return [hold, ...(await copiesOf(this.prisma.withoutScope(), hold.delivery.source.organization_id, hold.id))];
  }

  /** Cada tienda responde por el aviso que entró por un correo suyo. */
  private askIn(storeId: number, rows: HeldRow[]): Promise<StoreAnswer> {
    const { delivery } = rowFor(rows, storeId);
    // Nequi: la cuenta que se comprobó por un correo vale para el mismo pago por el otro.
    const known = [...new Set(rows.flatMap((row) => row.notice.destination_account_last4 ?? []))];
    const last4 = delivery.data.destination_account_last4 ?? (known.length === 1 ? known[0] : null);
    return inStore(storeId, delivery.source.organization_id, () =>
      this.ask(storeId, { ...delivery, data: { ...delivery.data, destination_account_last4: last4 } }),
    );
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
    const { data } = delivery;
    if (data.amount == null || !data.occurred_at) return { reason: 'unreadable', candidates: answers.map((answer) => answer.store_id) };
    const owners = answers.filter((answer) => answer.owns_account);
    if (owners.length === 1) return this.ifOn(owners[0], 'no_sale');
    const possible = answers.filter((answer) => answer.may_own);
    // La otra tienda puede no haber registrado su venta todavía: aquí la venta no decide.
    if (!owners.length && possible.length > 1 && possible.some((answer) => answer.several_accounts)) {
      return { reason: 'several_accounts', candidates: possible.map((answer) => answer.store_id) };
    }
    // El aviso no dice la cuenta, pero solo una tienda pudo recibirlo: no hay nada que preguntar.
    if (!owners.length && possible.length === 1) return this.ifOn(possible[0], 'no_sale');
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
    // Sin saber la cuenta, una venta a otro banco tampoco es de este aviso.
    const accountsFor = (bank: string | null, digits: string | null): number[] =>
      accounts
        .filter((account) => noticeBankAgrees(bank, account.bank_name, account.bank_code) !== false)
        .filter((account) => !digits || lastDigits(account.account_number) === digits)
        .map((account) => account.id);
    const saleAccounts = accountsFor(data.bank, last4);
    return {
      store_id: storeId,
      last4,
      owns_account: !!last4 && saleAccounts.length > 0,
      ...(await this.freeSale(storeId, data, last4, accountsFor)),
      account_ids: saleAccounts,
      may_own: accounts.some((account) => possible.some((each) => each.id === account.id)),
      several_accounts: possible.length > 1,
    };
  }

  /**
   * ¿La tienda tiene una venta pendiente por ese valor y sin su aviso? La que ya
   * tiene uno esperando que la validen no atrae el siguiente: puede ser el de otra
   * tienda que todavía no registra su venta.
   */
  private async freeSale(
    storeId: number,
    data: NoticeData,
    last4: string | null,
    accountsFor: (bank: string | null, last4: string | null) => number[],
  ): Promise<Pick<StoreAnswer, 'has_sale' | 'rivals'>> {
    if (data.amount == null || !data.occurred_at) return { has_sale: false, rivals: null };
    const settings = await this.matching.getSettings();
    const pending = await this.matching.loadPendingPayments(
      this.matching.salesNear([{ occurred_at: data.occurred_at }], settings),
    );
    const salesFor = (amount: number, occurredAt: Date, accountIds: number[]): LoadedPayment[] =>
      pending.filter(
        (payment) =>
          amountMatches(payment.amount, amount, settings) &&
          withinWindow(payment, occurredAt, settings) &&
          (payment.bank_account_id == null || accountIds.includes(payment.bank_account_id)),
      );
    const mine = salesFor(data.amount, data.occurred_at, accountsFor(data.bank, last4));
    if (!mine.length) return { has_sale: false, rivals: null };

    // Un peso de más a cada lado: aquí solo se acota la consulta.
    const reach = (sale: LoadedPayment) => amountTolerance(sale.amount, settings) + 1;
    const where = {
      store_id: storeId,
      status: { in: ['unassigned', 'untrusted'] },
      use: { is: null },
      occurred_at: { not: null },
      amount: {
        gte: Math.min(...mine.map((sale) => sale.amount - reach(sale))),
        lte: Math.max(...mine.map((sale) => sale.amount + reach(sale))),
      },
    } satisfies Prisma.bank_payment_noticesWhereInput;
    const rivals = await this.prisma.withoutScope().bank_payment_notices.findMany({
      where,
      select: { id: true, amount: true, occurred_at: true, bank: true, destination_account_last4: true },
      orderBy: { id: 'asc' },
    });
    const refs = (sales: LoadedPayment[]) => sales.map((sale) => sale.ref);
    return {
      has_sale: leavesSaleFree(
        rivals.map((rival) =>
          refs(salesFor(Number(rival.amount), rival.occurred_at as Date, accountsFor(rival.bank, rival.destination_account_last4))),
        ),
        refs(mine),
      ),
      rivals: { where, ids: rivals.map((rival) => rival.id) },
    };
  }

  /** Con el candado puesto: mientras se preguntaba, ¿la tienda recibió otro aviso que cubra esa venta? */
  private async gotAnother(tx: any, { rivals }: StoreAnswer): Promise<boolean> {
    if (!rivals) return false;
    return !!(await tx.bank_payment_notices.findFirst({
      where: { ...rivals.where, id: { notIn: rivals.ids } },
      select: { id: true },
    }));
  }

  /** `tx` va sin alcance de tienda: cada consulta dice la suya. */
  private async saveIn(answer: StoreAnswer, { source, data, baseHash }: Delivery, tx: any, contentHash?: string) {
    const known = { ...data, destination_account_last4: answer.last4 };
    const saved = await saveNotice(tx, { storeId: answer.store_id, source, baseHash, contentHash, data: known });
    await tx.payment_assistant_settings.updateMany({
      where: { store_id: answer.store_id },
      data: { last_notice_at: new Date() },
    });
    return saved;
  }

  /** Si ya estaba guardado en esa tienda, vuelve a quedar usable esa misma fila. */
  private async saveHeld(answer: StoreAnswer, { delivery, notice }: HeldRow, tx: any) {
    if (notice.notice_id == null) return this.saveIn(answer, delivery, tx);
    const { status, status_reason } = delivery.data;
    const restored = await tx.bank_payment_notices.updateMany({
      where: { id: notice.notice_id, store_id: answer.store_id },
      data: {
        status,
        status_reason,
        destination_account_last4: answer.last4,
        duplicate_of_notice_id: null,
        discarded_at: null,
      },
    });
    if (restored.count) return { id: notice.notice_id, original_id: notice.notice_id };
    // Estaba en otra tienda del mismo correo: allá queda su copia.
    const { content_hash } = await tx.bank_payment_notices.findUniqueOrThrow({ where: { id: notice.notice_id }, select: { content_hash: true } });
    const saved = await this.saveIn(answer, delivery, tx, content_hash);
    await tx.bank_payment_notices.update({ where: { id: notice.notice_id }, data: asCopyOf(saved.original_id) });
    return saved;
  }

  // ==================== A la espera ====================

  /** Los que tienen a esta tienda entre las posibles, los pueda responder esta persona o no. */
  private async waitingHere(only: Prisma.payment_notice_holdsWhereInput = {}) {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return [];
    const active = await this.activeStoreIds();
    const rows = await this.prisma.withoutScope().payment_notice_holds.findMany({
      where: {
        ...only,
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
      .filter((row) => row.choices.includes(storeId));
  }

  /** Cuántos espera que responda otra persona. Solo el número: el aviso puede ser de otra tienda. */
  async waitingForOwner(): Promise<{ count: number }> {
    const mine = new Set((await manageableStores(this.prisma)).map((store) => store.id));
    return { count: (await this.waitingHere()).filter((row) => !row.choices.every((id) => mine.has(id))).length };
  }

  /**
   * Los de ese valor y esas horas que pueden ser de esta tienda. Quien consulta un
   * pago no elige la tienda: solo sirve para no decirle que el banco no avisó.
   */
  async mayBeFromHere(amount: number, from: Date, to: Date): Promise<HeldNotice[]> {
    const rows = await this.waitingHere({ occurred_at: { gte: from, lte: to } });
    return rows
      .map((row) => row.notice as unknown as HeldNotice)
      .filter((notice) => notice.amount != null && Math.abs(Number(notice.amount) - amount) < 0.01);
  }

  /** Avisos que esperan tienda, para quien maneja todas las tiendas en duda. */
  async list() {
    const mine = new Map((await manageableStores(this.prisma)).map((store) => [store.id, store.name]));
    if (!mine.size) return [];
    return (await this.waitingHere())
      .filter((row) => row.choices.every((id) => mine.has(id)))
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
    const held = await readHeld(this.prisma.withoutScope(), hold.id);
    const answer = await this.askIn(storeId, await this.groupOf(held));
    const noticeId = (await this.resolve(hold.id, answer, held.delivery, userId)) as number;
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

  /**
   * Reserva la espera y guarda el aviso a la vez: dos personas no lo mandan a dos
   * tiendas. `asked`: los que se tuvieron en cuenta; si mientras tanto llegó otro
   * o la tienda recibió uno que cubre su venta, no se entrega y devuelve `null`:
   * se vuelve a preguntar.
   */
  private resolve(
    holdId: number,
    answer: StoreAnswer,
    delivery: Delivery,
    userId: number | null,
    asked?: HeldRow[],
  ): Promise<number | null> {
    const { source, data, baseHash } = delivery;
    return this.prisma.withoutScope().$transaction(async (tx) => {
      // Primero el candado, como al recibir: así nadie espera al otro.
      await lockPayment(tx, source.organization_id, data, baseHash);
      const copies = await copiesOf(tx, source.organization_id, holdId);
      if (asked && (asked.length !== copies.length + 1 || (await this.gotAnother(tx, answer)))) return null;
      const taken = await tx.payment_notice_holds.updateMany({
        where: { id: holdId, status: 'pending' },
        data: { status: 'assigned', resolved_store_id: answer.store_id, resolved_at: new Date(), resolved_by_user_id: userId },
      });
      if (!taken.count) throw new VendixHttpException(ErrorCodes.PAYVAL_HOLD_NOT_FOUND);
      const rows = [await readHeld(tx, holdId), ...copies];
      const chosen = rowFor(rows, answer.store_id);
      const saved = await this.saveHeld(answer, chosen, tx);
      await tx.payment_notice_holds.update({
        where: { id: chosen.id },
        data: { status: 'assigned', resolved_store_id: answer.store_id, resolved_notice_id: saved.id, resolved_at: new Date() },
      });
      await settleHeld(tx, rows.filter((row) => row.id !== chosen.id), saved.original_id, answer.store_id);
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
        if ((await this.settle(hold.id)) != null) delivered += 1;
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
