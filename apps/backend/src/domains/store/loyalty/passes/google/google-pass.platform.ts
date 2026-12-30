import { createHash } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { type LoyaltyCard, LoyaltyCardsService, storeReward } from '../../cards/loyalty-cards.service';
import { LoyaltyTurnService } from '../../cards/loyalty-turn.service';
import { PassImagesService } from '../pass-images.service';
import {
  type IssuerCredentials,
  type PassNotice,
  type PassPlatform,
  PassProgramRejectedError,
  type PassToSync,
} from '../pass-platform';
import {
  googleClass,
  googleClassId,
  googleExpiredObject,
  googleMessage,
  googleObject,
  googleObjectId,
} from './google-pass.content';
import { type GoogleAnswer, GoogleWalletClient } from './google-wallet.client';

type Program = LoyaltyCard['account']['program'];

/** Cada cuánto se vuelve a mirar la clase de un comercio aunque nada haya cambiado. */
const CLASS_CHECK_SECONDS = 3_600;

/** QUI-1492 §10 — deja en Google Wallet lo mismo que muestra el enlace de la tarjeta. */
@Injectable()
export class GooglePassPlatform implements PassPlatform {
  readonly platform = 'google' as const;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly cards: LoyaltyCardsService,
    private readonly turns: LoyaltyTurnService,
    private readonly images: PassImagesService,
    private readonly client: GoogleWalletClient,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  check(issuer: IssuerCredentials, signal: AbortSignal): Promise<void> {
    return this.client.check(issuer, signal);
  }

  /** De a uno por pase, y se lee con el turno tomado: el último en escribir trae lo más nuevo. */
  sync(pass: PassToSync, issuer: IssuerCredentials, signal: AbortSignal): Promise<void> {
    return this.turns.run(`pass:${pass.id}`, () => this.write(pass.id, issuer, signal));
  }

  /**
   * Google no descarta un mensaje repetido, así que primero se mira si ya está: un intento
   * que se cortó a la mitad no vuelve a sonar.
   */
  notify(
    pass: { id: number },
    issuer: IssuerCredentials,
    notice: PassNotice,
    signal: AbortSignal,
  ): Promise<'sent' | 'not_saved'> {
    return this.turns.run(`pass:${pass.id}`, async () => {
      signal.throwIfAborted();
      const saved = await this.prisma.loyalty_passes.findFirst({
        where: { id: pass.id, status: { in: ['created', 'installed'] }, object_ref: { not: null } },
        select: { object_ref: true },
      });
      if (!saved?.object_ref) return 'not_saved';
      const path = `loyaltyObject/${saved.object_ref}`;
      const { status, body } = await this.client.call(issuer, { method: 'GET', path, accept: [404] }, signal);
      if (status === 404) return 'not_saved';
      await this.record(pass.id, saved.object_ref, body.hasUsers);
      if (body.hasUsers !== true) return 'not_saved';
      const messages = Array.isArray(body.messages) ? (body.messages as SavedMessage[]) : [];
      if (messages.some(({ id }) => id === notice.id)) return 'sent';

      const current = messages.filter((message) => !isOver(message));
      if (current.length < messages.length) {
        // `TEXT`: volver a escribir uno que ya sonó no lo hace sonar.
        const kept = current.map((message) => ({ ...message, messageType: 'TEXT' }));
        await this.client.call(issuer, { method: 'PATCH', path, body: { messages: kept } }, signal);
      }
      await this.client.call(
        issuer,
        { method: 'POST', path: `${path}/addMessage`, body: { message: googleMessage(notice) }, once: true },
        signal,
      );
      return 'sent';
    });
  }

  private async write(pass_id: number, issuer: IssuerCredentials, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const pass = await this.prisma.loyalty_passes.findUniqueOrThrow({
      where: { id: pass_id },
      select: { card_id: true, status: true, object_ref: true, card: { select: { public_id: true } } },
    });
    const id = googleObjectId(issuer.issuer_id, pass.card.public_id);
    const card = pass.status === 'voided' ? null : await this.cards.findUsable(pass.card_id);
    if (!card) {
      // Si nunca se creó, no hay nada que vencer.
      await this.client.call(
        issuer,
        { method: 'PATCH', path: `loyaltyObject/${id}`, body: googleExpiredObject, accept: [404] },
        signal,
      );
      return;
    }
    const { program } = card.account;
    const class_id = await this.ensureClass(program, issuer, signal);
    const body = await this.content(card, id, class_id);
    let answer: GoogleAnswer;
    try {
      answer = await this.put('loyaltyObject', id, body, pass.object_ref === id, issuer, signal);
    } catch (error) {
      // Pudo ser la clase: el próximo intento la vuelve a revisar.
      await this.redis.del(classKey(class_id)).catch(() => undefined);
      throw error;
    }
    await this.record(pass_id, id, answer.body.hasUsers);
  }

  private async content(card: LoyaltyCard, id: string, class_id: string) {
    const store_id = card.store_id ?? card.account.program.owner_store_id;
    const [progress, { ends_on }, store, domain] = await Promise.all([
      this.cards.progress(card),
      this.cards.validity(card.account.program),
      this.prisma.stores.findUniqueOrThrow({
        where: { id: store_id },
        select: { name: true, timezone: true, store_settings: { select: { settings: true } } },
      }),
      this.prisma.domain_settings.findFirst({
        where: { store_id, domain_type: 'ecommerce', status: 'active', is_primary: true },
        orderBy: { updated_at: 'desc' },
        select: { hostname: true },
      }),
    ]);
    const settings = store.store_settings?.settings as {
      general?: { timezone?: string; currency?: string };
    } | null;
    return googleObject({
      id,
      class_id,
      holder_name: card.holder_name,
      scan_code: card.scan_code,
      verified: card.link_status === 'confirmed',
      progress,
      goal: storeReward(progress.version, store_id),
      ends_on,
      store: {
        name: store.name,
        timezone: resolveTimezoneCascade(store.timezone, settings?.general?.timezone),
        currency: settings?.general?.currency || 'COP',
        hostname: domain?.hostname.replace(/^https?:\/\//, '').replace(/\/.*$/, '') ?? null,
      },
    });
  }

  /** La clase del comercio, creada y al día. Con Redis solo se revisa si algo cambió o cada hora. */
  private async ensureClass(program: Program, issuer: IssuerCredentials, signal: AbortSignal) {
    const id = googleClassId(issuer.issuer_id, program.public_id);
    const owner = await this.prisma.stores.findUniqueOrThrow({
      where: { id: program.owner_store_id },
      select: { name: true, logo_url: true },
    });
    const input = {
      id,
      store_name: owner.name,
      title: program.card_title || program.name,
      background: program.bg_color,
    };
    const print = createHash('sha256')
      .update(JSON.stringify([input, program.logo_s3_key, owner.logo_url]))
      .digest('hex');
    if ((await this.redis.get(classKey(id)).catch(() => null)) === print) return id;

    const wanted = googleClass({ ...input, logo_url: await this.images.publicUrl(program.id) });
    signal.throwIfAborted();
    const path = `loyaltyClass/${id}`;
    const { status, body } = await this.client.call(issuer, { method: 'GET', path, accept: [404] }, signal);
    if (status === 404 || !includes(body, wanted)) {
      // Google la aprueba sola; al corregirla se vuelve a pedir.
      await this.put('loyaltyClass', id, { ...wanted, reviewStatus: 'UNDER_REVIEW' }, status !== 404, issuer, signal);
    } else if (/^rejected$/i.test(String(body.reviewStatus))) {
      throw new PassProgramRejectedError(
        'Google rechazó la tarjeta de esta tienda: hay que cambiar su nombre o su logo',
        { id: program.id, store_name: owner.name },
      );
    }
    await this.redis.set(classKey(id), print, 'EX', CLASS_CHECK_SECONDS).catch(() => undefined);
    return id;
  }

  /** Crea o corrige. Si otro servidor se adelantó, corrige: nunca quedan dos. */
  private async put(
    kind: 'loyaltyClass' | 'loyaltyObject',
    id: string,
    body: object,
    exists: boolean,
    issuer: IssuerCredentials,
    signal: AbortSignal,
  ): Promise<GoogleAnswer> {
    const patch = (accept: number[] = []) =>
      this.client.call(issuer, { method: 'PATCH', path: `${kind}/${id}`, body, accept }, signal);
    if (exists) {
      const answer = await patch([404]);
      if (answer.status !== 404) return answer;
    }
    const created = await this.client.call(issuer, { method: 'POST', path: kind, body, accept: [409] }, signal);
    return created.status === 409 ? patch() : created;
  }

  /** `hasUsers` lo llena Google: así se sabe si la persona la guardó o la quitó. */
  private async record(id: number, object_ref: string, has_users: unknown): Promise<void> {
    const now = new Date();
    await this.prisma.loyalty_passes.update({ where: { id }, data: { object_ref } });
    if (has_users === true) {
      await this.prisma.loyalty_passes.updateMany({
        where: { id, status: 'created' },
        data: { status: 'installed', installed_at: now, removed_at: null },
      });
    } else if (has_users === false) {
      await this.prisma.loyalty_passes.updateMany({
        where: { id, status: 'installed' },
        data: { status: 'removed', removed_at: now },
      });
    }
  }
}

interface SavedMessage {
  id?: string;
  displayInterval?: { end?: { date?: string } };
}

const isOver = ({ displayInterval }: SavedMessage): boolean =>
  !!displayInterval?.end?.date && new Date(displayInterval.end.date) <= new Date();

const classKey = (id: string): string => `loyalty:google:class:${id}`;

/** Lo que Google tiene ya incluye lo que queremos; los campos que él agrega no cuentan. */
function includes(remote: unknown, wanted: unknown): boolean {
  if (wanted === null) return remote === null || remote === undefined;
  if (typeof wanted !== 'object') return remote === wanted;
  if (remote === null || typeof remote !== 'object') return false;
  return Object.entries(wanted).every(([key, value]) =>
    includes((remote as Record<string, unknown>)[key], value),
  );
}
