import { Injectable, Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { S3Service } from '../../../../common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { SUPPORTED_BANKS, signerPending, supportedBank } from '../payment-validation.types';
import type { BankGuideMailProvider, UpdateBankGuideDto } from '../dto/bank-guide.dto';
import { DUPLICATE_SOURCE_REASON } from '../contracts/notice-source.contract';
import { assertCanEditSource } from '../sources/notice-source.access';
import { defaultSource, noticesOf, pickSource, storeSources, StoreSource } from '../sources/notice-source.store';

/**
 * Carpeta con las imágenes que reemplazan a las ilustraciones del paso a paso.
 * Para actualizar una sin publicar versión se sube un archivo con el nombre de
 * la ilustración: `platform/bank-guide/gmail-filter.webp`. Al quitarlo vuelve
 * la ilustración incluida en Vendix. Nunca subir capturas con datos reales.
 */
export const BANK_GUIDE_IMAGES_PREFIX = 'platform/bank-guide/';
const IMAGE_FILE = /^([a-z0-9-]{1,60})\.(?:webp|png|jpg|svg)$/;
const IMAGES_TTL_MS = 5 * 60 * 1000;
const IMAGES_TIMEOUT_MS = 3 * 1000;

interface StoredGuide {
  bank?: string;
  step?: number;
  mail_provider?: BankGuideMailProvider;
  alerts_ready?: boolean;
  /** Dirección y correo para los que se confirmó el reenvío: si alguno cambia, hay que rehacerlo. */
  forwarding_for?: string | null;
  /** Cuándo se corrigió la conexión: lo que llegó antes ya no dice cómo está. */
  changed_at?: string;
  requested_banks?: string[];
}

export interface BankGuideProgress {
  bank: string | null;
  step: number | null;
  mail_provider: BankGuideMailProvider | null;
  alerts_ready: boolean;
  forwarding_confirmed: boolean;
  requested_banks: string[];
  changed_at: string | null;
  /** Último aviso aceptado de cualquier banco, y del banco elegido en la guía. */
  accepted_at: string | null;
  bank_accepted_at: string | null;
  /** Ese último aviso del banco elegido, para mostrarlo en la prueba. */
  bank_accepted_id: number | null;
  /** El último aviso del banco no se aceptó, y por qué. */
  refused: { reason: string; received_at: string } | null;
}

type NoticeFacts = Pick<BankGuideProgress, 'accepted_at' | 'bank_accepted_at' | 'bank_accepted_id' | 'refused'>;

interface NoticeRow {
  id: number;
  bank: string | null;
  status: string;
  status_reason: string | null;
  forwarder_authorized: boolean;
  received_at: Date;
}

/** Bancos cuya firma aún no se puede comprobar: sus avisos llegan bien y los revisa una persona. */
const SIGNER_PENDING_BANKS = SUPPORTED_BANKS.filter(signerPending).map((bank) => bank.key);

/**
 * Llegó bien y una persona lo descartó (la transferencia de prueba no es una
 * venta), o el mismo pago ya había llegado por otro correo: la conexión funciona.
 */
const ARRIVED_WELL = {
  status: 'discarded',
  status_reason: { in: ['manual', DUPLICATE_SOURCE_REASON] },
  forwarder_authorized: true,
  OR: [{ signature_verified: true }, { bank: { in: SIGNER_PENDING_BANKS } }],
};
/** Avisos que dicen cómo está la conexión. Los correos descartados al recibirlos no cuentan. */
const COUNTED = [{ status: { not: 'discarded' } }, ARRIVED_WELL];
const ACCEPTED = [
  { status: { not: 'discarded' }, status_reason: null },
  {
    status: { not: 'discarded' },
    status_reason: 'unsigned',
    forwarder_authorized: true,
    bank: { in: SIGNER_PENDING_BANKS },
  },
  ARRIVED_WELL,
];

interface GuideRow {
  connection_guide: unknown;
  mailbox_local_part: string | null;
  authorized_forwarder_email: string | null;
}

/**
 * QUI-1447 — avance del paso a paso «Conectar mi banco». Vive en el servidor
 * porque se empieza en el celular y el paso de Gmail se hace en un computador.
 * No enciende ni cambia nada del asistente: eso sigue en su configuración.
 * Cada correo que avisa tiene su propio avance (QUI-1467); sin decir cuál, es
 * el primero de la tienda.
 */
@Injectable()
export class PaymentBankGuideService {
  private readonly logger = new Logger(PaymentBankGuideService.name);
  private imagesCache: { at: number; value: Promise<Record<string, string>> } | null = null;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
  ) {}

  private getStoreId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  private async load(
    storeId: number,
    sourceId?: number,
  ): Promise<{ row: GuideRow | null; source: StoreSource | null; mirrored: boolean }> {
    const sources = await storeSources(this.prisma, storeId);
    const source = pickSource(sources, sourceId);
    const mirrored = !source || (source.scope === 'store' && source.id === defaultSource(sources)?.id);
    if (!source) return { row: await this.loadSettings(storeId), source, mirrored };
    const { connection_guide, mailbox_local_part, email } = source;
    return { row: { connection_guide, mailbox_local_part, authorized_forwarder_email: email }, source, mirrored };
  }

  private async loadSettings(storeId: number): Promise<GuideRow | null> {
    return this.prisma.payment_assistant_settings.findFirst({
      where: { store_id: storeId },
      select: { connection_guide: true, mailbox_local_part: true, authorized_forwarder_email: true },
    });
  }

  private stored(row: GuideRow | null): StoredGuide {
    const value = row?.connection_guide;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as StoredGuide) : {};
  }

  /** `null` mientras falte la dirección de Vendix o el correo: no hay reenvío que confirmar. */
  private forwardingKey(row: GuideRow | null): string | null {
    return row?.mailbox_local_part && row.authorized_forwarder_email
      ? `${row.mailbox_local_part}|${row.authorized_forwarder_email}`
      : null;
  }

  /** `null` si se aceptó. Sin firma comprobable (Nequi), el correo que lo reenvió sí tiene que ser el autorizado. */
  private refusal(notice: NoticeRow): string | null {
    if (notice.status === 'discarded') return null;
    if (notice.status_reason === 'unsigned' && signerPending(supportedBank(notice.bank))) {
      return notice.forwarder_authorized ? null : 'forwarder_not_authorized';
    }
    return notice.status_reason;
  }

  /** Lo que dicen los avisos recibidos desde la última corrección. */
  private async noticeFacts(storeId: number, guide: StoredGuide, source: StoreSource | null): Promise<NoticeFacts> {
    const latest = (where: Record<string, unknown>): Promise<NoticeRow | null> =>
      this.prisma.bank_payment_notices.findFirst({
        where: {
          store_id: storeId,
          ...(source ? { AND: [noticesOf(source)] } : {}),
          ...(guide.changed_at ? { received_at: { gt: new Date(guide.changed_at) } } : {}),
          ...where,
        },
        orderBy: [{ received_at: 'desc' }, { id: 'desc' }],
        select: { id: true, bank: true, status: true, status_reason: true, forwarder_authorized: true, received_at: true },
      });
    const last = await latest({ OR: COUNTED });
    const reason = last && this.refusal(last);
    const accepted = reason ? await latest({ OR: ACCEPTED }) : last;
    const ofBank =
      !accepted || !guide.bank || accepted.bank === guide.bank
        ? accepted
        : await latest({ OR: ACCEPTED, bank: guide.bank });
    const iso = (notice: NoticeRow | null) => (notice ? new Date(notice.received_at).toISOString() : null);
    // Un correo de la organización pudo entregar su último aviso a otra tienda: también prueba la conexión.
    const elsewhere = source?.scope === 'organization' && !accepted ? this.lastNoticeSince(source, guide) : null;
    return {
      accepted_at: iso(accepted) ?? elsewhere,
      bank_accepted_at: iso(ofBank) ?? elsewhere,
      bank_accepted_id: ofBank?.id ?? null,
      refused: last && reason ? { reason, received_at: new Date(last.received_at).toISOString() } : null,
    };
  }

  private lastNoticeSince(source: StoreSource, guide: StoredGuide): string | null {
    const last = source.last_notice_at ? new Date(source.last_notice_at) : null;
    return last && (!guide.changed_at || last > new Date(guide.changed_at)) ? last.toISOString() : null;
  }

  private view(row: GuideRow | null, guide: StoredGuide, facts: NoticeFacts): BankGuideProgress {
    const key = this.forwardingKey(row);
    return {
      bank: guide.bank ?? null,
      step: guide.step ?? null,
      mail_provider: guide.mail_provider ?? null,
      alerts_ready: guide.alerts_ready === true,
      forwarding_confirmed: key !== null && guide.forwarding_for === key,
      requested_banks: guide.requested_banks ?? [],
      changed_at: guide.changed_at ?? null,
      ...facts,
    };
  }

  async get(sourceId?: number): Promise<BankGuideProgress> {
    const storeId = this.getStoreId();
    const { row, source } = await this.load(storeId, sourceId);
    const guide = this.stored(row);
    return this.view(row, guide, await this.noticeFacts(storeId, guide, source));
  }

  async update(dto: UpdateBankGuideDto, sourceId?: number): Promise<BankGuideProgress> {
    const storeId = this.getStoreId();
    const { row, source, mirrored } = await this.load(storeId, sourceId);
    if (source) await assertCanEditSource(this.prisma, source);
    const guide: StoredGuide = { ...this.stored(row) };
    if (dto.bank !== undefined) {
      // Cada banco tiene sus propias alertas y su propio filtro de correo.
      if (guide.bank && guide.bank !== dto.bank) {
        guide.alerts_ready = false;
        guide.forwarding_for = null;
      }
      guide.bank = dto.bank;
    }
    if (dto.step !== undefined) guide.step = dto.step;
    if (dto.mail_provider !== undefined) guide.mail_provider = dto.mail_provider;
    if (dto.alerts_ready !== undefined) guide.alerts_ready = dto.alerts_ready;
    if (dto.forwarding_confirmed !== undefined) {
      guide.forwarding_for = dto.forwarding_confirmed ? this.forwardingKey(row) : null;
      // Se corrigió algo: los avisos anteriores ya no prueban nada. Confirmar de
      // nuevo una conexión que ya funciona no la pone en duda.
      const facts = dto.forwarding_confirmed ? await this.noticeFacts(storeId, guide, source) : null;
      if (!facts?.accepted_at || facts.refused) guide.changed_at = new Date().toISOString();
    }
    if (dto.requested_banks) {
      guide.requested_banks = [...new Set(dto.requested_banks.map((name) => name.trim()).filter(Boolean))];
    }
    // Mismo patrón de guardado que la configuración: la fila nace con todo apagado.
    await this.prisma.$transaction(async (tx: any) => {
      if (source) await tx.payment_notice_sources.update({ where: { id: source.id }, data: { connection_guide: guide } });
      if (!mirrored) return;
      await tx.payment_assistant_settings.upsert({
        where: { store_id: storeId },
        create: { store_id: storeId, connection_guide: guide },
        update: { connection_guide: guide },
      });
    });
    return this.view(row, guide, await this.noticeFacts(storeId, guide, source));
  }

  /** Imágenes subidas por Vendix, por nombre de ilustración. Sin ellas (o si falla) se usan las incluidas. */
  async images(): Promise<Record<string, string>> {
    if (!this.imagesCache || Date.now() - this.imagesCache.at > IMAGES_TTL_MS) {
      this.imagesCache = { at: Date.now(), value: this.loadImages() };
    }
    return this.imagesCache.value;
  }

  private async loadImages(): Promise<Record<string, string>> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), IMAGES_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.signImages(), timeout]);
    } catch (e) {
      this.logger.warn(`Bank guide images not available: ${e instanceof Error ? e.message : 'unknown error'}`);
      return {};
    } finally {
      clearTimeout(timer);
    }
  }

  private async signImages(): Promise<Record<string, string>> {
    const { objects } = await this.s3.listObjectsPage(BANK_GUIDE_IMAGES_PREFIX);
    const images: Record<string, string> = {};
    for (const { key } of objects) {
      const slug = IMAGE_FILE.exec(key.slice(BANK_GUIDE_IMAGES_PREFIX.length))?.[1];
      const url = slug ? await this.s3.signUrl(key) : undefined;
      if (slug && url) images[slug] = url;
    }
    return images;
  }
}
