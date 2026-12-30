import { Injectable } from '@nestjs/common';
import { QrService } from '@common/services/qr.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { termsText, termsVersion } from '../../../ecommerce/loyalty/loyalty-terms';
import { readScanCode } from '../cards/card-codes';
import type { LinkStatus } from '../cards/card-link.rules';
import { type LoyaltyCard, LoyaltyCardsService, type OpenProgram } from '../cards/loyalty-cards.service';
import type { CreateLoyaltyCardDto } from '../dto/loyalty-cards.dto';
import { GooglePassService } from '../passes/google/google-pass.service';
import { isLoyaltyOpen, LoyaltySettingsService } from '../settings/loyalty-settings.service';

export interface LoyaltyCounterStatus {
  /** `false`: la caja se ve como siempre. */
  open: boolean;
  /** El premio solo se usa escaneando la tarjeta. */
  requires_card: boolean;
  /** Lo que se le lee al cliente al darle la tarjeta; `null` si hoy no se dan nuevas. */
  offer: { terms_version: string; terms: string[]; program_terms: string | null } | null;
}

export interface LoyaltyCounterCard {
  card_id: string;
  code: string;
  link_status: LinkStatus;
  customer: { id: number; name: string };
  /** El nombre que escribió la persona en ese enlace. */
  holder_name: string | null;
  /** Sin confirmar: los clientes que tienen ese celular. */
  candidates: Array<{ id: number; name: string }>;
}

export interface LoyaltyNewCard extends LoyaltyCounterCard {
  /** Para que el cliente abra su tarjeta; `null` si la tienda no tiene dirección en línea. */
  link: { url: string; qr: string } | null;
}

const CLOSED: LoyaltyCounterStatus = { open: false, requires_card: false, offer: null };
const QR_PIXELS = 480;

/** QUI-1492 — reconocer y dar la tarjeta en la caja y en la mesa. */
@Injectable()
export class LoyaltyCounterService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly cards: LoyaltyCardsService,
    private readonly google: GooglePassService,
    private readonly qr: QrService,
  ) {}

  async status(store_id: number): Promise<LoyaltyCounterStatus> {
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) return CLOSED;
    const [program, options] = await Promise.all([
      this.cards.openProgram(store_id),
      this.prisma.store_loyalty_settings.findUnique({
        where: { store_id },
        select: { redeem_requires_card: true },
      }),
    ]);
    return {
      open: true,
      requires_card: options?.redeem_requires_card ?? false,
      offer: program && (await this.offer(program, store_id)),
    };
  }

  /** De quién es la tarjeta que se escaneó. */
  async scan(store_id: number, code: string): Promise<LoyaltyCounterCard> {
    await this.assertOpen(store_id);
    const scan_code = readScanCode(code);
    if (!scan_code) throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
    const card = await this.cards.findByScanCode(scan_code, store_id);
    // Se inscribió en otra sede del programa: al comprar aquí también es cliente de esta.
    const user_id = card.account.customer_id;
    await this.prisma.store_users.upsert({
      where: { store_id_user_id: { store_id, user_id } },
      create: { store_id, user_id },
      update: {},
    });
    return this.view(card, store_id);
  }

  /** Da la tarjeta con la persona presente. */
  async enroll(store_id: number, user_id: number, dto: CreateLoyaltyCardDto): Promise<LoyaltyNewCard> {
    await this.assertOpen(store_id);
    const program = await this.cards.openProgram(store_id);
    if (!program) throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    const phone = this.cards.normalizePhone(dto.phone);
    if (!phone) {
      throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, 'Escribe un número de celular válido.', {
        field: 'phone',
      });
    }
    const google = await this.google.available(store_id);
    if (dto.terms_version !== termsVersion(program.current_version.id, google)) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_TERMS_CHANGED);
    }
    const { card_token } = await this.cards.enroll({
      store_id,
      program,
      first_name: dto.first_name,
      last_name: dto.last_name || undefined,
      phone,
      marketing_opt_in: dto.marketing_opt_in,
      terms_version: dto.terms_version,
      source: 'pos',
      counter: { user_id, customer_id: dto.customer_id },
    });
    const card = await this.cards.findByToken(card_token, store_id);
    const [view, link] = await Promise.all([this.view(card, store_id), this.link(card_token, store_id)]);
    return { ...view, link };
  }

  private async offer(program: OpenProgram, store_id: number) {
    const [store, google] = await Promise.all([
      this.prisma.stores.findUniqueOrThrow({ where: { id: store_id }, select: { name: true } }),
      this.google.available(store_id),
    ]);
    return {
      terms_version: termsVersion(program.current_version.id, google),
      terms: termsText(store.name, google),
      program_terms: program.current_version.terms_text,
    };
  }

  private async view(card: LoyaltyCard, store_id: number): Promise<LoyaltyCounterCard> {
    const candidates = await this.cards.candidates(card, store_id);
    const { customer_id } = card.account;
    return {
      card_id: card.public_id,
      code: card.scan_code,
      link_status: card.link_status as LinkStatus,
      customer: { id: customer_id, name: candidates.find((row) => row.id === customer_id)?.name ?? '' },
      holder_name: card.holder_name,
      candidates: card.link_status === 'confirmed' ? [] : candidates,
    };
  }

  private async link(card_token: string, store_id: number): Promise<LoyaltyNewCard['link']> {
    const domain = await this.prisma.domain_settings.findFirst({
      where: { store_id, domain_type: 'ecommerce', status: 'active' },
      orderBy: [{ is_primary: 'desc' }, { updated_at: 'desc' }],
      select: { hostname: true },
    });
    if (!domain) return null;
    const url = `https://${domain.hostname.replace(/^https?:\/\//, '')}/fidelidad/${card_token}`;
    return { url, qr: await this.qr.generateDataUrl(url, QR_PIXELS) };
  }

  private async assertOpen(store_id: number): Promise<void> {
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
  }
}
