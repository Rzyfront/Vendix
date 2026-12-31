import { Injectable, Logger } from '@nestjs/common';
import { Prisma, user_state_enum } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { localDateString, resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import { STAFF_WHATSAPP_WHERE } from '../../orders/shared/sale-lane.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import {
  findStoreCustomersByContact,
  isSamePhone,
  phoneDigits,
  typedPhoneIdentifier,
} from '../../../../messaging/contacts/contact-customer-resolver';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  type ConsentChanges,
  type ConsentDb,
  recordConsentChanges,
} from '../../customers/consent/customer-consent';
import { CustomersService } from '../../customers/customers.service';
import { isFinalConsumerDocument } from '../../invoicing/validators/customer-fiscal-identity.validator';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { LIVE_TITULAR_INVOICE_WHERE } from '../../orders/utils/invoice-lock.util';
import { LoyaltyEvaluatorService } from '../evaluator/loyalty-evaluator.service';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { readLoyaltySale } from '../ledger/sale-facts.reader';
import { hasEnded } from '../programs/loyalty-programs.service';
import { rewardProductName } from '../programs/program-rules';
import { PROGRAM_STORE, rewardStores } from '../programs/program-stores';
import { LoyaltySecretsService } from '../loyalty-secrets.service';
import { isLoyaltyAvailable, isLoyaltyOpen, LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { isCardToken, newCardToken, newScanCode } from './card-codes';
import {
  canRedeemOnline,
  type CardSource,
  consentAtConfirmation,
  consentAtSignup,
  consentFromCard,
  type LinkStatus,
  type PromotionConsent,
  seesWholeCard,
} from './card-link.rules';
import { LoyaltyTurnService } from './loyalty-turn.service';

type Tx = Prisma.TransactionClient;

export const VERSION = {
  reward_product: { select: { name: true } },
  reward_variant: { select: { name: true, sku: true } },
  // Con qué producto cumple cada sede que comparte la tarjeta.
  store_items: {
    where: { role: 'reward' },
    select: {
      store_id: true,
      product: { select: { name: true } },
      variant: { select: { name: true, sku: true } },
    },
  },
} as const;

const PROGRAM = {
  current_version: { include: VERSION },
  stores: { select: PROGRAM_STORE },
} as const;

export type LoyaltyVersion = Prisma.loyalty_program_versionsGetPayload<{ include: typeof VERSION }>;
export type LoyaltyProgram = Prisma.loyalty_programsGetPayload<{ include: typeof PROGRAM }>;
/** Un programa que hoy recibe clientes nuevos. */
export type OpenProgram = LoyaltyProgram & { current_version: LoyaltyVersion };

const CARD = {
  store: { select: { name: true } },
  account: {
    include: {
      program: { include: PROGRAM },
      cycle_version: { include: VERSION },
      customer: { select: { id: true, phone: true } },
    },
  },
} as const;
export type LoyaltyCard = Prisma.loyalty_cardsGetPayload<{ include: typeof CARD }>;

/** Lo que se gana en una sede: su producto equivalente, como al entregar el premio. */
export function storeReward(version: LoyaltyVersion, store_id: number) {
  const number = (value: Prisma.Decimal | null) => (value === null ? null : Number(value));
  const { product, variant } = version.store_items.find((item) => item.store_id === store_id) ?? {
    product: version.reward_product,
    variant: version.reward_variant,
  };
  return {
    type: version.reward_type,
    name: rewardProductName(product, variant),
    value: number(version.reward_value),
    max_discount: number(version.reward_max_discount),
  };
}

const CONSENT = {
  whatsapp_consent: true,
  sms_consent: true,
  email_consent: true,
  consent_updated_at: true,
} as const;

export interface EnrollInput {
  store_id: number;
  program: OpenProgram;
  first_name: string;
  last_name?: string;
  phone: string;
  marketing_opt_in: boolean;
  terms_version: string;
  source: CardSource;
  /** La orden desde la que se activa: la de la mesa o la que acaba de hacer. */
  order_id?: number | null;
  /** La orden es la de una mesa abierta, no la de un enlace impreso. */
  at_table?: boolean;
  /** Quien entró con su cuenta en esta tienda. */
  session_customer_id?: number | null;
  /** La da alguien de la tienda con la persona presente: queda confirmada, salvo que el celular ya sea de otro. */
  counter?: { user_id: number; customer_id?: number };
}

/** La orden que se junta, y lo que hace falta para reconocer a quien está en su mesa. */
type LinkInput = Pick<EnrollInput, 'store_id' | 'at_table' | 'first_name'> & { order_id: number };

/** El avance y los premios que este enlace puede mostrar. */
export interface CardProgress {
  version: LoyaltyVersion;
  stamps: number;
  paused: boolean;
  rewards: Array<{
    id: string;
    type: string;
    name: string | null;
    value: number | null;
    max_discount: number | null;
    expires_at: Date | null;
    reserved: boolean;
  }>;
  /** Lo que una campaña dejó en la tarjeta y sigue vigente; el premio adelantado ya es un premio. */
  benefits: CardBenefit[];
}

export interface CardBenefit {
  kind: 'double_stamp' | 'coupon';
  message: string | null;
  ends_at: Date | null;
  coupon_code: string | null;
  /** La sede de la campaña: solo allí cuenta. */
  store_name: string;
  timezone: string | null;
}

interface Holder {
  customer_id: number;
  status: Exclude<LinkStatus, 'revoked'>;
  phone_key: string | null;
}

/** Lo que aceptó, como queda en la tarjeta. */
interface AcceptedTerms {
  terms_version: string | null;
  terms_source: string;
  terms_accepted_at: Date;
}

const closedAccount = () => ({
  status: 'closed',
  closed_at: new Date(),
  phone_key: null,
  notices_enabled: false,
});

const holderName = (person: { first_name: string; last_name?: string | null }): string =>
  [person.first_name, person.last_name].filter(Boolean).join(' ').slice(0, 80);

const confirmedByAccount = (customer_id: number) => ({
  confirmed_by: customer_id,
  confirmed_at: new Date(),
  confirmed_how: 'account',
});

const confirmedAtCounter = (user_id: number) => ({
  confirmed_by: user_id,
  confirmed_at: new Date(),
  confirmed_how: 'counter',
});

/** Un nombre de relleno: en la mesa no escribió el suyo. */
const PLACEHOLDER_NAMES: readonly string[] = ['invitado', 'cliente'];

const firstWord = (name: string): string =>
  name.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase().split(/\s+/)[0];

/** Como lo escribe la gente aquí, para que las demás búsquedas lo encuentren. */
const savedPhone = (phone: string): string =>
  phone.startsWith('+57') ? phone.slice(3) : phoneDigits(phone);

/** Cuánto antes que la orden pudo identificarse: en algunas mesas la abre después el mesero. */
const SAME_VISIT_MS = 3_600_000;

/** Otra activación con el mismo celular ganó el puesto. */
class HolderMoved extends Error {}

const isRaced = (error: unknown): boolean =>
  error instanceof HolderMoved ||
  (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002');

/** QUI-1492 — quién tiene una tarjeta, sus enlaces y sus datos. Los sellos son del libro. */
@Injectable()
export class LoyaltyCardsService {
  private readonly logger = new Logger(LoyaltyCardsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly secrets: LoyaltySecretsService,
    private readonly ledger: LoyaltyLedgerService,
    private readonly customers: CustomersService,
    private readonly history: OrderHistoryService,
    private readonly turns: LoyaltyTurnService,
    private readonly evaluator: LoyaltyEvaluatorService,
  ) {}

  /** El programa que la tienda ofrece hoy, o `null`. No mira los interruptores. */
  async openProgram(store_id: number, now = new Date()): Promise<OpenProgram | null> {
    const joined = await this.prisma.loyalty_program_stores.findFirst({
      where: { store_id, active: true },
      select: { program: { include: PROGRAM } },
    });
    const program = joined?.program;
    if (!program?.current_version || program.status !== 'active') return null;
    if (program.starts_at && program.starts_at > now) return null;
    if (program.ends_at && program.ends_at <= now) return null;
    return program as OpenProgram;
  }

  /** El celular en formato internacional, o `null` si no es un número válido. */
  normalizePhone(phone: string): string | null {
    const value = typedPhoneIdentifier(phone)?.value ?? '';
    if (!/^\+\d{10,15}$/.test(value)) return null;
    // En Colombia, un celular: diez cifras que empiezan por 3.
    return value.startsWith('+57') && !/^\+573\d{9}$/.test(value) ? null : value;
  }

  // ── Activar ────────────────────────────────────────────────────────────────

  /** Da un enlace nuevo a quien activa. `phone` ya viene normalizado. */
  async enroll(input: EnrollInput): Promise<{ card_token: string; status: LinkStatus }> {
    const phone_key = this.secrets.hmac('phone', input.phone);
    const { card, token, born } = await this.turns.run(`${input.program.id}:${phone_key}`, () =>
      this.enrollInTurn(input, phone_key),
    );
    // La tarjeta ya existe: un fallo de los sellos no la quita.
    const failed = (error: Error) =>
      this.logger.error(`Tarjeta ${card.id}: activada sin sellos al día: ${error.message}`);
    const { order_id } = input;
    if (order_id) {
      await this.linkOrder(card, { ...input, order_id }, born).catch(async (error: Error) => {
        failed(error);
        // El barrido no ve una inscripción: si la venta alcanzó a enlazarse, se vuelve a pedir.
        await this.evaluator.wake(input.store_id, { type: 'order', id: order_id });
      });
    }
    await this.ledger.welcome(card.account_id).catch(failed);
    return { card_token: token, status: card.link_status as LinkStatus };
  }

  private async enrollInTurn(input: EnrollInput, phone_key: string) {
    for (let attempt = 1; ; attempt++) {
      try {
        const holder = await this.findHolder(input, phone_key);
        await this.assertOwnRecord(holder.customer_id);
        return await this.openCard(input, holder);
      } catch (error) {
        if (!isRaced(error) || attempt === 3) throw error;
      }
    }
  }

  /** «Consumidor final» es la ficha de todas las ventas sin nombre: nunca tiene tarjeta. */
  private async assertOwnRecord(customer_id: number): Promise<void> {
    const customer = await this.prisma.users.findUnique({
      where: { id: customer_id },
      select: { document_number: true },
    });
    if (!isFinalConsumerDocument(customer?.document_number)) return;
    throw new VendixHttpException(
      ErrorCodes.SYS_VALIDATION_001,
      'No se pudo activar la tarjeta con ese celular. Pide ayuda en la tienda.',
      { field: 'phone' },
    );
  }

  /** De quién es la tarjeta. Solo crea un cliente si el celular no es de nadie. */
  private async findHolder(input: EnrollInput, phone_key: string): Promise<Holder> {
    const { store_id, program, phone } = input;
    const present = input.counter?.customer_id ?? input.session_customer_id;
    if (present) {
      const customer = await this.sessionCustomer(present, store_id);
      if (customer) {
        const own_phone =
          isSamePhone(phone, customer.phone) || (!!input.counter && (await this.completePhone(customer, store_id, phone)));
        return { customer_id: customer.id, status: 'confirmed', phone_key: own_phone ? phone_key : null };
      }
    }

    const known = (customer_id: number): Holder => ({ customer_id, status: 'unconfirmed', phone_key });
    const account = await this.prisma.loyalty_accounts.findFirst({
      where: { program_id: program.id, phone_key, status: { not: 'closed' } },
      select: { id: true, customer: { select: { id: true, phone: true, state: true } } },
    });
    if (account) {
      const { customer } = account;
      if (customer.state !== user_state_enum.archived && isSamePhone(phone, customer.phone)) {
        return known(customer.id);
      }
      // Ese cliente cambió de número o lo archivaron: el celular queda libre.
      await this.prisma.loyalty_accounts.update({
        where: { id: account.id },
        data: { phone_key: null },
      });
    }

    const contact = { kind: 'phone', value: phone } as const;
    const others = rewardStores(program).filter((id) => id !== store_id);
    for (const id of [store_id, ...others]) {
      const owners = await findStoreCustomersByContact(this.prisma, id, contact);
      if (owners.length) return known(await this.pickOwner(owners, input));
    }

    const saved_phone = savedPhone(phone);
    const diner = await this.tableGuest(this.prisma, input);
    if (diner?.same_name) {
      // En la mesa ya había dado su nombre: se completa esa ficha, no se crea otra.
      const { count } = await this.prisma.users.updateMany({
        where: { id: diner.id, OR: [{ phone: null }, { phone: '' }] },
        data: { phone: saved_phone, updated_at: new Date() },
      });
      if (count > 0) return { customer_id: diner.id, status: 'new', phone_key };
    }

    const guest = await this.inStore(store_id, program.organization_id, () =>
      this.customers.resolveTableGuestCustomer(store_id, {
        first_name: input.first_name,
        last_name: input.last_name,
        phone: saved_phone,
      }),
    );
    return guest.was_created
      ? { customer_id: guest.customer_id, status: 'new', phone_key }
      : known(guest.customer_id);
  }

  /** El cliente de la venta no tenía celular: se le guarda, si no es el de otro cliente. */
  private async completePhone(
    customer: { id: number; phone: string | null },
    store_id: number,
    phone: string,
  ): Promise<boolean> {
    if (customer.phone?.trim()) return false;
    const owners = await findStoreCustomersByContact(this.prisma, store_id, { kind: 'phone', value: phone });
    if (owners.length) return false;
    const { count } = await this.prisma.users.updateMany({
      where: { id: customer.id, OR: [{ phone: null }, { phone: '' }] },
      data: { phone: savedPhone(phone), updated_at: new Date() },
    });
    return count > 0;
  }

  /**
   * Quien en esta mesa se identificó sin celular en esta misma visita: una ficha con un
   * nombre o un correo y nada más. Con otro nombre es otra persona: no cuenta.
   */
  private async tableGuest(
    db: Pick<Tx, 'orders'>,
    { at_table, order_id, store_id, first_name }: Pick<EnrollInput, 'at_table' | 'order_id' | 'store_id' | 'first_name'>,
  ): Promise<{ id: number; same_name: boolean } | null> {
    if (!at_table || !order_id) return null;
    const order = await db.orders.findFirst({
      where: {
        id: order_id,
        store_id,
        users: { OR: [{ phone: null }, { phone: '' }], loyalty_accounts: { none: {} } },
      },
      select: {
        created_at: true,
        users: { select: { id: true, first_name: true, created_at: true } },
      },
    });
    const guest = order?.users;
    if (!order?.created_at || !guest?.created_at) return null;
    if (guest.created_at.getTime() < order.created_at.getTime() - SAME_VISIT_MS) return null;
    if ((await db.orders.count({ where: { customer_id: guest.id, id: { not: order_id } } })) > 0) return null;
    const name = firstWord(guest.first_name);
    const same_name = name === firstWord(first_name);
    return same_name || PLACEHOLDER_NAMES.includes(name) ? { id: guest.id, same_name } : null;
  }

  /** Varios clientes con el mismo celular: el de esta orden, el que ya tiene tarjeta o el más antiguo. */
  private async pickOwner(owners: number[], { order_id, store_id, program }: EnrollInput) {
    if (owners.length === 1) return owners[0];
    if (order_id) {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id, store_id },
        select: { customer_id: true },
      });
      if (order?.customer_id && owners.includes(order.customer_id)) return order.customer_id;
    }
    const account = await this.prisma.loyalty_accounts.findFirst({
      where: { program_id: program.id, customer_id: { in: owners }, status: { not: 'closed' } },
      orderBy: { id: 'asc' },
      select: { customer_id: true },
    });
    return account?.customer_id ?? owners[0];
  }

  /** `null` también para «Consumidor final»: es no tener cliente. */
  private async sessionCustomer(id: number, store_id: number) {
    const customer = await this.prisma.users.findFirst({
      where: {
        id,
        state: { not: user_state_enum.archived },
        store_users: { some: { store_id } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: { id: true, phone: true, first_name: true, last_name: true, document_number: true },
    });
    return isFinalConsumerDocument(customer?.document_number) ? null : customer;
  }

  private newLink() {
    const token = newCardToken();
    return {
      token,
      link: {
        token_hash: this.secrets.hmac('token', token),
        token_enc: this.secrets.encrypt(token),
        scan_code: newScanCode(),
      },
    };
  }

  private openCard(input: EnrollInput, holder: Holder) {
    const { store_id, program, counter } = input;
    const { token, link } = this.newLink();
    const link_status = counter && holder.status === 'new' ? 'confirmed' : holder.status;
    return this.prisma.$transaction(async (tx: Tx) => {
      // Un cliente de otra sede del programa: aquí también es cliente, y su permiso es de esta tienda.
      await tx.store_users.upsert({
        where: { store_id_user_id: { store_id, user_id: holder.customer_id } },
        create: { store_id, user_id: holder.customer_id },
        update: {},
      });
      const { account, born } = await this.openAccount(tx, program, store_id, holder, {
        terms_version: input.terms_version,
        terms_source: input.source,
        terms_accepted_at: new Date(),
      });
      const card = await tx.loyalty_cards.create({
        data: {
          account_id: account.id,
          ...link,
          link_status,
          created_via: input.source,
          store_id,
          holder_name: holderName(input),
          marketing_opt_in: input.marketing_opt_in || null,
          terms_version: input.terms_version,
          ...(link_status === 'confirmed' &&
            (counter ? confirmedAtCounter(counter.user_id) : confirmedByAccount(holder.customer_id))),
        },
      });
      if (link_status === 'confirmed') await this.revokeUnproven(tx, account.id, card.id);
      const row = await this.consentOf(tx, store_id, holder.customer_id);
      await this.saveConsent(tx, {
        store_id,
        customer_id: holder.customer_id,
        changes: consentAtSignup(input.marketing_opt_in, holder.status, row),
      });
      return { card, token, born };
    });
  }

  /**
   * La tarjeta del cliente en el programa: la que tenía, la que cerró o una nueva.
   * Un desconocido no cambia lo que aceptó el dueño ni le prende los avisos.
   * `born`: nace aquí; volver a activar una cerrada no cuenta.
   */
  private async openAccount(
    tx: Tx,
    program: OpenProgram,
    store_id: number,
    holder: Holder,
    terms: AcceptedTerms,
  ) {
    const { customer_id, status } = holder;
    const owner = holder.phone_key
      ? await tx.loyalty_accounts.findFirst({
          where: { program_id: program.id, phone_key: holder.phone_key, status: { not: 'closed' } },
          select: { customer_id: true },
        })
      : null;
    const shared = owner !== null && owner.customer_id !== customer_id;
    // Con la persona comprobada, su celular puede ser también el de otra tarjeta.
    if (shared && status !== 'confirmed') throw new HolderMoved();
    const phone_key = shared ? null : holder.phone_key;
    const proven = status !== 'unconfirmed';
    const existing = await tx.loyalty_accounts.findUnique({
      where: { program_id_customer_id: { program_id: program.id, customer_id } },
    });
    if (!existing) {
      const account = await tx.loyalty_accounts.create({
        data: {
          organization_id: program.organization_id,
          program_id: program.id,
          customer_id,
          phone_key,
          cycle_version_id: program.current_version.id,
          enrolled_store_id: store_id,
          notices_enabled: proven,
          ...terms,
        },
      });
      return { account, born: true };
    }
    const closed = existing.status === 'closed';
    const account = await tx.loyalty_accounts.update({
      where: { id: existing.id },
      data: {
        ...(phone_key && { phone_key }),
        ...(closed && { status: 'active', closed_at: null, notices_enabled: proven }),
        ...(proven && terms),
      },
    });
    return { account, born: false };
  }

  /**
   * La compra desde la que activó. Si la orden no tiene cliente queda a su nombre;
   * nunca reemplaza a otro. Con factura (también en borrador) o cartera abierta no se
   * toca, como al editarla: esa compra no se enlaza ni da sello. `order_id` lo da el
   * servidor, a partir del enlace de la mesa o del pedido.
   *
   * Sin confirmar, la orden sigue sin cliente: la factura y las reseñas saldrían a
   * nombre del dueño del celular. El sello llega por el enlace (`loyaltyCustomer`) y la
   * compra pasa a su nombre cuando la caja lo confirma.
   *
   * Una venta ya pagada solo se toma si la tarjeta nace con ella (`born`): el tiquete
   * trae ese enlace impreso, y con una tarjeta de antes se juntarían sellos ajenos.
   */
  private async linkOrder(
    card: { id: number; account_id: number; link_status: string },
    input: LinkInput,
    born: boolean,
  ): Promise<void> {
    const { order_id, store_id } = input;
    const source = { type: 'order', id: order_id } as const;
    const { customer_id, organization_id } = await this.prisma.loyalty_accounts.findUniqueOrThrow({
      where: { id: card.account_id },
      select: { customer_id: true, organization_id: true },
    });
    const outcome = await this.inStore(store_id, organization_id, () =>
      this.prisma.$transaction(async (tx: Tx): Promise<'linked' | 'paid_before' | 'not_own'> => {
        // Con la orden tomada: un cobro u otra activación a la vez espera a saber de quién es.
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order_id} AND store_id = ${store_id} FOR UPDATE`;
        if (!born) {
          const sale = await readLoyaltySale(tx, source);
          if (sale?.paid_at && sale.balance_due <= 0) return 'paid_before';
        }
        const order = await tx.orders.findFirst({
          where: { id: order_id, store_id },
          select: {
            customer_id: true,
            loyalty_card_orders: { select: { card: { select: { account_id: true } } } },
          },
        });
        if (!order) return 'not_own';
        if (order.customer_id !== customer_id) {
          // Otra persona ya la sumó a su tarjeta.
          if (order.loyalty_card_orders.some((row) => row.card.account_id !== card.account_id)) {
            return 'not_own';
          }
          const allowed =
            order.customer_id !== null
              ? (await this.tableGuest(tx, input)) !== null
              : card.link_status === 'unconfirmed'
                ? await this.isFree(tx, order_id, store_id)
                : await this.takeOrder(tx, order_id, store_id, customer_id);
          if (!allowed) return 'not_own';
        }
        // Dos toques seguidos la juntan una sola vez.
        await tx.loyalty_card_orders.createMany({
          data: [{ card_id: card.id, order_id }],
          skipDuplicates: true,
        });
        return 'linked';
      }),
    );
    if (outcome === 'not_own') return;
    const measured = await this.ledger.evaluate(source);
    // Si ya sumaba por su cuenta en esta tarjeta, este teléfono también la ve.
    if (outcome === 'paid_before' && measured?.account_id === card.account_id && measured.stamps > 0) {
      await this.prisma.loyalty_card_orders.createMany({
        data: [{ card_id: card.id, order_id }],
        skipDuplicates: true,
      });
    }
  }

  /**
   * Junta una compra a una tarjeta que ya existe, con las reglas de `linkOrder`: una ya
   * pagada sin los datos de su dueño no suma. No dice si sumó.
   */
  async joinOrder({ id, account_id, link_status }: LoyaltyCard, order_id: number, store_id: number): Promise<void> {
    try {
      await this.linkOrder({ id, account_id, link_status }, { order_id, store_id, first_name: '' }, false);
    } catch (error) {
      // Si alcanzó a enlazarse, sus sellos se vuelven a pedir.
      await this.evaluator.wake(store_id, { type: 'order', id: order_id });
      throw error;
    }
  }

  /** Si ese enlace abre una tarjeta de ese programa en esta tienda. */
  async opensProgram(token: unknown, program_id: number, store_id: number): Promise<boolean> {
    const card = await this.lookup(token);
    return (
      card !== null &&
      card.link_status !== 'revoked' &&
      card.account.program_id === program_id &&
      this.worksIn(card, store_id)
    );
  }

  /**
   * Si una compra en línea se puede juntar a una tarjeta: sigue en pie, cumple para dar
   * sello, no está en la de nadie y no es de otro cliente que el que entró con su cuenta
   * (`null`: nadie entró).
   */
  async canJoinOrder(
    order_id: number,
    store_id: number,
    customer_id: number | null,
    version: LoyaltyVersion,
  ): Promise<boolean> {
    const order = await this.prisma.orders.findFirst({
      where: {
        id: order_id,
        store_id,
        ...(customer_id !== null && { OR: [{ customer_id }, { customer_id: null }] }),
        channel: { in: ['ecommerce', 'whatsapp'] },
        // QUI-1533: el pedido de WhatsApp que registró la tienda no es una compra en línea.
        NOT: STAFF_WHATSAPP_WHERE,
        state: { notIn: ['draft', 'cancelled', 'refunded'] },
        loyalty_card_orders: { none: {} },
      },
      select: { customer_id: true },
    });
    if (!order) return false;
    if (order.customer_id === null && !(await this.isFree(this.prisma, order_id, store_id))) return false;
    return this.ledger.qualifies({ type: 'order', id: order_id }, version);
  }

  /** Quien entró con su cuenta ya tiene la tarjeta de ese programa. */
  async hasCard(customer_id: number, program_id: number): Promise<boolean> {
    const where = { customer_id, program_id, status: { not: 'closed' } };
    return (await this.prisma.loyalty_accounts.count({ where })) > 0;
  }

  /** Sin cliente, ni factura viva, ni cartera abierta. */
  private async isFree(
    tx: Pick<Tx, 'orders' | 'accounts_receivable'>,
    order_id: number,
    store_id: number,
  ): Promise<boolean> {
    const open_receivables = await tx.accounts_receivable.count({
      where: {
        store_id,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: order_id,
        balance: { gt: 0 },
        status: { notIn: ['paid', 'cancelled', 'written_off'] },
      },
    });
    if (open_receivables > 0) return false;
    return (await tx.orders.count({ where: this.freeOrder(order_id, store_id) })) > 0;
  }

  private freeOrder(id: number, store_id: number) {
    return { id, store_id, customer_id: null, invoices: { none: LIVE_TITULAR_INVOICE_WHERE } };
  }

  /** Pone el cliente solo si la orden está libre, y lo anota en su historial. */
  private async takeOrder(
    tx: Tx,
    order_id: number,
    store_id: number,
    customer_id: number,
  ): Promise<boolean> {
    if (!(await this.isFree(tx, order_id, store_id))) return false;
    // Se vuelve a mirar en la misma escritura: la factura pudo nacer entre tanto.
    const { count } = await tx.orders.updateMany({
      where: this.freeOrder(order_id, store_id),
      // Una orden lleva cliente o alias, nunca los dos (`orders_customer_xor_alias`).
      data: { customer_id, customer_alias: null, updated_at: new Date() },
    });
    if (count === 0) return false;
    await this.history.record(tx, {
      orderId: order_id,
      storeId: store_id,
      type: 'customer_changed',
      payload: { from_customer_id: null, to_customer_id: customer_id },
    });
    return true;
  }

  /** Confirmada la persona, las compras de ese enlace que seguían sin cliente pasan a su nombre. */
  private async takeLinkedOrders(
    card_id: number,
    customer_id: number,
    organization_id: number,
  ): Promise<void> {
    const orders = await this.prisma.orders.findMany({
      where: { customer_id: null, loyalty_card_orders: { some: { card_id } } },
      orderBy: { id: 'asc' },
      select: { id: true, store_id: true },
    });
    for (const { id, store_id } of orders) {
      await this.inStore(store_id, organization_id, () =>
        this.prisma.$transaction(async (tx: Tx) => {
          await tx.$queryRaw`SELECT id FROM orders WHERE id = ${id} FOR UPDATE`;
          await this.takeOrder(tx, id, store_id, customer_id);
        }),
      );
    }
  }

  // ── El enlace ──────────────────────────────────────────────────────────────

  /** El enlace vigente, si su programa funciona en esta tienda. */
  async findByToken(token: unknown, store_id: number): Promise<LoyaltyCard> {
    return this.usableIn(await this.lookup(token), store_id);
  }

  /** La tarjeta que se escaneó. */
  async findByScanCode(scan_code: string, store_id: number): Promise<LoyaltyCard> {
    const card = await this.prisma.loyalty_cards.findUnique({ where: { scan_code }, include: CARD });
    return this.usableIn(card, store_id);
  }

  /**
   * El dueño de la tarjeta, si con ese enlace puede usar premios en línea sin entrar con
   * su cuenta; si no, `null`. Un celular escrito en el pedido no prueba quién compra.
   */
  async onlineBuyer(token: unknown, store_id: number): Promise<number | null> {
    const card = await this.lookup(token);
    return card && this.worksIn(card, store_id) && canRedeemOnline(card.link_status)
      ? card.account.customer_id
      : null;
  }

  /**
   * Los premios de un enlace para un pedido en línea; `null` si no abre en esta tienda.
   * `new` y `unconfirmed` responden `can_use: false`, sin decir de quién es el celular.
   */
  async linkRewards(
    token: unknown,
    store_id: number,
  ): Promise<{ can_use: boolean; rewards: CardProgress['rewards'] } | null> {
    const card = await this.lookup(token);
    if (!card || card.link_status === 'revoked' || !this.worksIn(card, store_id)) return null;
    if (!canRedeemOnline(card.link_status)) return { can_use: false, rewards: [] };
    if (card.account.status !== 'active') return null;
    return { can_use: true, rewards: await this.rewards(card.account_id) };
  }

  /** Los premios de quien entró con su cuenta que se entregan en esta tienda. */
  async customerRewards(customer_id: number, store_id: number): Promise<CardProgress['rewards']> {
    const accounts = await this.prisma.loyalty_accounts.findMany({
      where: { customer_id, status: 'active' },
      orderBy: { id: 'desc' },
      select: { id: true, program: { select: { ends_at: true, stores: { select: PROGRAM_STORE } } } },
    });
    const here = accounts.filter(({ program }) => rewardStores(program).includes(store_id));
    return (await Promise.all(here.map(({ id }) => this.rewards(id)))).flat();
  }

  private async lookup(token: unknown): Promise<LoyaltyCard | null> {
    if (!isCardToken(token)) return null;
    return this.prisma.loyalty_cards.findUnique({
      where: { token_hash: this.secrets.hmac('token', token) },
      include: CARD,
    });
  }

  private worksIn(card: LoyaltyCard, store_id: number): boolean {
    const { program, status } = card.account;
    return status !== 'closed' && rewardStores(program).includes(store_id);
  }

  private async usableIn(card: LoyaltyCard | null, store_id: number): Promise<LoyaltyCard> {
    if (!card || card.link_status === 'revoked' || card.account.status === 'closed') {
      throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
    }
    if (this.worksIn(card, store_id)) return card;
    const { program } = card.account;
    const had_it = program.stores.some((row) => row.store_id === store_id);
    const stores = had_it ? await this.claimStores(program) : [];
    if (!stores.length) throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
    throw new VendixHttpException(
      ErrorCodes.LOYALTY_CARD_STORE_LEFT,
      `Esta tienda ya no tiene esta tarjeta. Los premios ganados se reclaman en: ${stores.join(', ')}.`,
      { stores },
    );
  }

  /** Los nombres de las sedes donde hoy se reclaman los premios de la tarjeta. */
  private async claimStores(program: LoyaltyProgram): Promise<string[]> {
    const rows = await this.prisma.stores.findMany({
      where: { id: { in: rewardStores(program) }, is_active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
    const open = await Promise.all(rows.map(async ({ id }) => isLoyaltyOpen(await this.settings.switches(id))));
    return rows.filter((_, index) => open[index]).map(({ name }) => name);
  }

  /** La tarjeta de un pase; `null` si su enlace ya no vale. */
  async findUsable(card_id: number): Promise<LoyaltyCard | null> {
    const card = await this.prisma.loyalty_cards.findUnique({ where: { id: card_id }, include: CARD });
    return !card || card.link_status === 'revoked' || card.account.status === 'closed' ? null : card;
  }

  /** Primer y último día, en la hora de la tienda dueña (Ley 1480 de 2011, art. 33). */
  async validity({ owner_store_id, status, starts_at, ends_at }: LoyaltyProgram) {
    const owner = await this.prisma.stores.findUniqueOrThrow({
      where: { id: owner_store_id },
      select: { timezone: true, store_settings: { select: { settings: true } } },
    });
    const settings = owner.store_settings?.settings as { general?: { timezone?: string } } | null;
    const timezone = resolveTimezoneCascade(owner.timezone, settings?.general?.timezone);
    return {
      starts_on: starts_at && localDateString(starts_at, timezone),
      ends_on: ends_at && localDateString(ends_at, timezone),
      ended: hasEnded({ status, ends_at }, new Date()),
    };
  }

  /**
   * §13.2 — la misma vista para la página y para la billetera: un enlace sin
   * confirmar solo muestra lo hecho desde ese teléfono, sin premios.
   */
  async progress({ id, link_status, account }: LoyaltyCard): Promise<CardProgress> {
    const whole = seesWholeCard(link_status);
    const { program } = account;
    const version = whole
      ? account.cycle_version
      : (program.current_version ?? account.cycle_version);
    const [stamps, rewards, benefits] = await Promise.all([
      whole ? account.stamps_balance : this.stampsOfThisPhone(id, account.id, version),
      whole ? this.rewards(account.id) : [],
      whole && account.status === 'active' && !hasEnded(program, new Date()) ? this.benefits(account.id) : [],
    ]);
    return {
      version,
      stamps: Math.min(Math.max(stamps, 0), version.stamps_required),
      // La pausa del programa la ven todos; el bloqueo de la tarjeta, solo su dueño.
      paused:
        (whole && account.status === 'blocked') ||
        (program.status === 'paused' && !hasEnded(program, new Date())),
      rewards,
      benefits,
    };
  }

  private async benefits(account_id: number): Promise<CardBenefit[]> {
    const now = new Date();
    const rows = await this.prisma.loyalty_benefit_accounts.findMany({
      where: {
        account_id,
        status: 'active',
        benefit: {
          kind: { in: ['double_stamp', 'coupon'] },
          starts_at: { lte: now },
          OR: [{ ends_at: null }, { ends_at: { gt: now } }],
        },
      },
      orderBy: { benefit_id: 'desc' },
      select: {
        benefit: {
          select: {
            kind: true,
            message: true,
            ends_at: true,
            coupon: { select: { code: true, is_active: true } },
            store: { select: { name: true, timezone: true } },
          },
        },
      },
    });
    return rows
      .map(({ benefit }) => benefit)
      .filter(({ kind, coupon }) => kind !== 'coupon' || coupon?.is_active)
      .map(({ kind, message, ends_at, coupon, store }) => ({
        kind: kind as CardBenefit['kind'],
        message,
        ends_at,
        coupon_code: coupon?.code ?? null,
        store_name: store.name,
        timezone: store.timezone,
      }));
  }

  /** El regalo y las compras hechas desde ese teléfono; nada anterior. */
  private async stampsOfThisPhone(card_id: number, account_id: number, version: LoyaltyVersion) {
    const orders = await this.prisma.loyalty_card_orders.findMany({
      where: { card_id },
      select: { order_id: true },
    });
    const { _sum } = await this.prisma.loyalty_evaluations.aggregate({
      where: {
        account_id,
        source_type: 'order',
        source_id: { in: orders.map((row) => row.order_id) },
      },
      _sum: { net_stamps: true },
    });
    return version.welcome_stamps + (_sum.net_stamps ?? 0);
  }

  private async rewards(account_id: number): Promise<CardProgress['rewards']> {
    const rows = await this.prisma.loyalty_rewards.findMany({
      where: {
        account_id,
        status: { in: ['available', 'reserved'] },
        OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
      },
      orderBy: [{ expires_at: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.public_id,
      type: row.reward_type,
      name: row.product_name,
      value: row.reward_value === null ? null : Number(row.reward_value),
      max_discount: row.max_discount === null ? null : Number(row.max_discount),
      expires_at: row.expires_at,
      reserved: row.status === 'reserved',
    }));
  }

  /**
   * El enlace que abre la página. Con la sesión del dueño, uno sin confirmar se cambia
   * por el suyo (`card_token`): pudo crearlo otra persona, que todavía lo tiene. Uno ya
   * anulado también lleva al suyo, por si la respuesta anterior no le llegó.
   */
  async openLink(
    token: unknown,
    store_id: number,
    session_customer_id: number | null,
  ): Promise<{ card: LoyaltyCard; card_token?: string }> {
    const opened = await this.lookup(token);
    if (
      !opened ||
      session_customer_id === null ||
      opened.account.customer_id !== session_customer_id ||
      opened.link_status === 'confirmed' ||
      !this.worksIn(opened, store_id)
    ) {
      return { card: await this.usableIn(opened, store_id) };
    }
    const owner = await this.sessionCustomer(session_customer_id, store_id);
    if (!owner) return { card: await this.usableIn(opened, store_id) };

    const { id, card_token } = await this.ownLink(opened, store_id, owner);
    const card = await this.prisma.loyalty_cards.findUnique({ where: { id }, include: CARD });
    return { card: await this.usableIn(card, store_id), card_token };
  }

  /**
   * El enlace confirmado con su cuenta: el que ya tenía o uno nuevo. No recibe nada de
   * lo que se respondió en el que abrió (promociones, avisos, condiciones, nombre):
   * nadie sabe si lo llenó el dueño.
   */
  private ownLink(
    opened: LoyaltyCard,
    store_id: number,
    owner: { id: number; first_name: string; last_name: string | null },
  ): Promise<{ id: number; card_token?: string }> {
    const { account_id } = opened;
    return this.prisma.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT id FROM loyalty_accounts WHERE id = ${account_id} FOR UPDATE`;
      // Con el turno tomado: pudo eliminarla, o la caja confirmar este enlace o pasarlo a otro.
      const [account, current] = await Promise.all([
        tx.loyalty_accounts.findUniqueOrThrow({ where: { id: account_id }, select: { status: true } }),
        tx.loyalty_cards.findUniqueOrThrow({
          where: { id: opened.id },
          select: { account_id: true, link_status: true },
        }),
      ]);
      if (account.status === 'closed' || current.account_id !== account_id) {
        throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
      }
      if (current.link_status === 'confirmed') return { id: opened.id };

      const own = await tx.loyalty_cards.findFirst({
        where: {
          account_id,
          link_status: 'confirmed',
          confirmed_how: 'account',
          confirmed_by: owner.id,
        },
        orderBy: { id: 'desc' },
        select: { id: true, token_enc: true },
      });
      if (own) {
        await this.revokeUnproven(tx, account_id, own.id);
        return { id: own.id, card_token: this.secrets.decrypt(own.token_enc) };
      }
      if (current.link_status === 'revoked') {
        throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
      }
      const { token, link } = this.newLink();
      const { id } = await tx.loyalty_cards.create({
        data: {
          account_id,
          ...link,
          link_status: 'confirmed',
          created_via: opened.created_via,
          store_id,
          holder_name: holderName(owner),
          ...confirmedByAccount(owner.id),
        },
        select: { id: true },
      });
      await this.revokeUnproven(tx, account_id, id);
      return { id, card_token: token };
    });
  }

  /** La caja confirma con la persona presente. Si varios tienen ese celular, elige. */
  async confirmAtCounter(input: {
    card_public_id: string;
    store_id: number;
    user_id: number;
    customer_id?: number;
  }): Promise<{ card_id: string; customer_id: number; link_status: LinkStatus }> {
    const { store_id } = input;
    if (!isLoyaltyAvailable(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
    const card = await this.usableIn(
      await this.prisma.loyalty_cards.findUnique({
        where: { public_id: input.card_public_id },
        include: CARD,
      }),
      store_id,
    );
    const current = card.account.customer_id;
    const done = (customer_id: number) =>
      ({ card_id: card.public_id, customer_id, link_status: 'confirmed' }) as const;

    if (card.link_status === 'confirmed') {
      if (input.customer_id && input.customer_id !== current) {
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'Esta tarjeta ya se confirmó a nombre de otro cliente.',
        );
      }
      return done(current);
    }

    const candidates = await this.candidates(card, store_id);
    if (candidates.length > 1 && !input.customer_id) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_CUSTOMER_REQUIRED, undefined, {
        candidates,
      });
    }
    const customer_id = input.customer_id ?? current;
    if (!candidates.some((row) => row.id === customer_id)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Ese cliente no tiene el celular de esta tarjeta.',
      );
    }
    await this.confirmCard(card, store_id, { by: input.user_id, customer_id });
    return done(customer_id);
  }

  /** Los clientes de la tienda con el celular de la tarjeta; siempre incluye al actual. */
  async candidates(card: LoyaltyCard, store_id: number): Promise<Array<{ id: number; name: string }>> {
    const { customer } = card.account;
    const contact = typedPhoneIdentifier(customer.phone);
    const ids = contact ? await findStoreCustomersByContact(this.prisma, store_id, contact) : [];
    const rows = await this.prisma.users.findMany({
      where: { id: { in: [...new Set([customer.id, ...ids])] } },
      orderBy: { id: 'asc' },
      select: { id: true, first_name: true, last_name: true, document_number: true },
    });
    const people = rows.filter((row) => !isFinalConsumerDocument(row.document_number));
    return people.map((row) => ({
      id: row.id,
      name: [row.first_name, row.last_name].filter(Boolean).join(' '),
    }));
  }

  private async confirmCard(
    { id, account_id, account }: LoyaltyCard,
    store_id: number,
    { by, customer_id }: { by: number; customer_id: number },
  ): Promise<void> {
    const final_account_id = await this.prisma.$transaction(async (tx: Tx) => {
      await tx.$queryRaw`SELECT id FROM loyalty_accounts WHERE id = ${account_id} FOR UPDATE`;
      // Con el turno tomado: otra caja pudo confirmar o anular mientras tanto.
      const card = await tx.loyalty_cards.findUniqueOrThrow({ where: { id } });
      if (card.link_status === 'revoked' || card.account_id !== account_id) {
        throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
      }
      const target =
        customer_id === account.customer_id
          ? account_id
          : await this.moveCard(tx, card, account, store_id, customer_id);

      const first = await tx.loyalty_cards.count({
        where: { account_id: target, id: { not: id }, confirmed_at: { not: null } },
      });
      await tx.loyalty_cards.update({
        where: { id },
        data: {
          account_id: target,
          link_status: 'confirmed',
          ...confirmedAtCounter(by),
        },
      });
      await this.revokeUnproven(tx, target, id);
      // Confirmado muestra más: el pase se vuelve a pintar.
      await tx.loyalty_passes.updateMany({
        where: { card_id: id, status: { in: ['created', 'installed'] } },
        data: { content_version: { increment: 1 } },
      });
      // Lo que la persona respondió en este enlace pasa a su tarjeta.
      const notices = card.notices_enabled ?? (first === 0 && card.link_status === 'unconfirmed' ? true : null);
      await tx.loyalty_accounts.update({
        where: { id: target },
        data: {
          ...(notices !== null && { notices_enabled: notices }),
          ...(card.terms_version && {
            terms_version: card.terms_version,
            terms_source: card.created_via,
            terms_accepted_at: card.created_at,
          }),
        },
      });
      const signup_store_id = card.store_id ?? store_id;
      // El permiso es de la sede donde se activó: ahí también tiene que ser cliente.
      await tx.store_users.upsert({
        where: { store_id_user_id: { store_id: signup_store_id, user_id: customer_id } },
        create: { store_id: signup_store_id, user_id: customer_id },
        update: {},
      });
      const row = await this.consentOf(tx, signup_store_id, customer_id);
      await this.saveConsent(tx, {
        store_id: signup_store_id,
        customer_id,
        actor_user_id: by,
        changes: consentAtConfirmation(card, row.consent_updated_at),
      });
      return target;
    });
    // La tarjeta ya quedó confirmada: un fallo aquí no la devuelve.
    await this.takeLinkedOrders(id, customer_id, account.program.organization_id).catch((error: Error) =>
      this.logger.error(`Tarjeta ${id}: confirmada con compras sin cliente: ${error.message}`),
    );
    if (final_account_id !== account_id) {
      await this.ledger
        .welcome(final_account_id)
        .catch((error: Error) =>
          this.logger.error(`Tarjeta ${id}: sin sello de regalo: ${error.message}`),
        );
    }
  }

  /**
   * El celular lo comparten varios y la tarjeta quedó a nombre de otro: pasa el
   * enlace, nunca los sellos. La anterior se cierra si nadie la ha usado.
   */
  private async moveCard(
    tx: Tx,
    card: { id: number; created_via: string; terms_version: string | null; created_at: Date },
    from: LoyaltyCard['account'],
    store_id: number,
    customer_id: number,
  ): Promise<number> {
    const program = from.program;
    if (!program.current_version) throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    const [links, sales] = await Promise.all([
      tx.loyalty_cards.count({
        where: { account_id: from.id, id: { not: card.id }, link_status: { not: 'revoked' } },
      }),
      tx.loyalty_evaluations.count({ where: { account_id: from.id, desired_stamps: { gt: 0 } } }),
    ]);
    // Una bloqueada no se cierra: volver a activarla la desbloquearía.
    if (links === 0 && sales === 0 && from.status === 'active') {
      await tx.loyalty_accounts.update({ where: { id: from.id }, data: closedAccount() });
    }
    const { account } = await this.openAccount(
      tx,
      program as OpenProgram,
      store_id,
      { customer_id, status: 'confirmed', phone_key: from.phone_key },
      {
        terms_version: card.terms_version,
        terms_source: card.created_via,
        terms_accepted_at: card.created_at,
      },
    );
    return account.id;
  }

  /** Al confirmar uno, los demás enlaces que nadie confirmó dejan de abrir. */
  private async revokeUnproven(tx: Tx, account_id: number, except_id: number): Promise<void> {
    await this.revoke(tx, {
      account_id,
      id: { not: except_id },
      link_status: { in: ['new', 'unconfirmed'] },
    });
  }

  /** Un enlace anulado no abre, no se puede reenviar y no guarda el nombre. */
  private async revoke(tx: Tx, where: Prisma.loyalty_cardsWhereInput): Promise<void> {
    const cards = await tx.loyalty_cards.findMany({ where, select: { id: true } });
    if (!cards.length) return;
    const ids = cards.map((card) => card.id);
    await tx.loyalty_cards.updateMany({
      where: { id: { in: ids } },
      data: { link_status: 'revoked', revoked_at: new Date(), token_enc: '', holder_name: null },
    });
    await tx.loyalty_passes.updateMany({
      // También el que la persona quitó del celular: la billetera aún guarda su nombre.
      where: { card_id: { in: ids }, status: { not: 'voided' } },
      data: { status: 'voided', content_version: { increment: 1 } },
    });
  }

  // ── Mis datos ──────────────────────────────────────────────────────────────

  async updatePreferences(
    card: LoyaltyCard,
    change: { promotions?: boolean; notices?: boolean },
  ): Promise<void> {
    const { customer_id } = card.account;
    await this.prisma.$transaction(async (tx: Tx) => {
      await tx.loyalty_cards.update({
        where: { id: card.id },
        data: {
          marketing_opt_in: change.promotions,
          ...(change.promotions !== undefined && { marketing_answered_at: new Date() }),
          notices_enabled: change.notices,
        },
      });
      if (change.notices !== undefined && seesWholeCard(card.link_status)) {
        await tx.loyalty_accounts.update({
          where: { id: card.account_id },
          data: { notices_enabled: change.notices },
        });
      }
      if (change.promotions !== undefined && card.store_id) {
        const row = await this.consentOf(tx, card.store_id, customer_id);
        await this.saveConsent(tx, {
          store_id: card.store_id,
          customer_id,
          changes: consentFromCard(change.promotions, card.link_status, row),
        });
      }
    });
  }

  /**
   * La persona elimina su tarjeta. Quedan las ventas, el libro sin nombre ni
   * celular y la prueba de lo que aceptó. Un enlace sin confirmar solo se borra a
   * sí mismo: no puede cerrar la tarjeta de otro.
   */
  async close(card: LoyaltyCard): Promise<void> {
    await this.prisma.$transaction(async (tx: Tx) => {
      if (!seesWholeCard(card.link_status)) return this.revoke(tx, { id: card.id });
      const { account_id } = card;
      await tx.$queryRaw`SELECT id FROM loyalty_accounts WHERE id = ${account_id} FOR UPDATE`;
      const { status } = await tx.loyalty_accounts.findUniqueOrThrow({
        where: { id: account_id },
        select: { status: true },
      });
      await tx.loyalty_accounts.update({
        where: { id: account_id },
        // Una bloqueada pierde sus datos y sigue bloqueada: activarla otra vez no la libera.
        data: { ...closedAccount(), ...(status === 'blocked' && { status }) },
      });
      await this.revoke(tx, { account_id, link_status: { not: 'revoked' } });
      await tx.loyalty_notices.deleteMany({ where: { account_id } });
    });
  }

  /** Los permisos del cliente en la tienda; sin fila, nadie le ha preguntado. */
  async consentOf(
    db: Pick<Tx, 'store_users'>,
    store_id: number,
    customer_id: number,
  ): Promise<PromotionConsent & { consent_updated_at: Date | null }> {
    const row = await db.store_users.findUnique({
      where: { store_id_user_id: { store_id, user_id: customer_id } },
      select: CONSENT,
    });
    return {
      whatsapp: row?.whatsapp_consent ?? 'unknown',
      sms: row?.sms_consent ?? 'unknown',
      email: row?.email_consent ?? 'unknown',
      consent_updated_at: row?.consent_updated_at ?? null,
    };
  }

  private async saveConsent(
    tx: Tx,
    input: {
      store_id: number;
      customer_id: number;
      changes: ConsentChanges;
      actor_user_id?: number;
    },
  ): Promise<void> {
    await recordConsentChanges(tx as unknown as ConsentDb, { ...input, source: 'loyalty_signup' });
  }

  /** Los servicios de la tienda leen la tienda del contexto, no de un parámetro. */
  private inStore<T>(store_id: number, organization_id: number, work: () => Promise<T>): Promise<T> {
    return RequestContextService.runIsolated(
      {
        store_id,
        organization_id,
        request_id: RequestContextService.getRequestId() ?? undefined,
        is_super_admin: false,
        is_owner: false,
      },
      async () => await work(),
    );
  }
}
