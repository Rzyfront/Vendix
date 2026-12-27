import { Injectable, Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { S3Service } from '../../../../common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { BankGuideMailProvider, UpdateBankGuideDto } from '../dto/bank-guide.dto';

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
  requested_banks?: string[];
}

export interface BankGuideProgress {
  bank: string | null;
  step: number | null;
  mail_provider: BankGuideMailProvider | null;
  alerts_ready: boolean;
  forwarding_confirmed: boolean;
  requested_banks: string[];
}

interface GuideRow {
  connection_guide: unknown;
  mailbox_local_part: string | null;
  authorized_forwarder_email: string | null;
}

/**
 * QUI-1447 — avance del paso a paso «Conectar mi banco». Vive en el servidor
 * porque se empieza en el celular y el paso de Gmail se hace en un computador.
 * No enciende ni cambia nada del asistente: eso sigue en su configuración.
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

  private async load(storeId: number): Promise<GuideRow | null> {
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

  private view(row: GuideRow | null, guide: StoredGuide): BankGuideProgress {
    const key = this.forwardingKey(row);
    return {
      bank: guide.bank ?? null,
      step: guide.step ?? null,
      mail_provider: guide.mail_provider ?? null,
      alerts_ready: guide.alerts_ready === true,
      forwarding_confirmed: key !== null && guide.forwarding_for === key,
      requested_banks: guide.requested_banks ?? [],
    };
  }

  async get(): Promise<BankGuideProgress> {
    const row = await this.load(this.getStoreId());
    return this.view(row, this.stored(row));
  }

  async update(dto: UpdateBankGuideDto): Promise<BankGuideProgress> {
    const storeId = this.getStoreId();
    const row = await this.load(storeId);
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
    }
    if (dto.requested_banks !== undefined) {
      guide.requested_banks = [...new Set(dto.requested_banks.map((name) => name.trim()).filter(Boolean))];
    }
    // Mismo patrón de guardado que la configuración: la fila nace con todo apagado.
    await this.prisma.$transaction(async (tx: any) =>
      tx.payment_assistant_settings.upsert({
        where: { store_id: storeId },
        create: { store_id: storeId, connection_guide: guide },
        update: { connection_guide: guide },
      }),
    );
    return this.view(row, guide);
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
