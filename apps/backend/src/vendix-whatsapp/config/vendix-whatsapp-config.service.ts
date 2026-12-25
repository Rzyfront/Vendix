import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditAction, AuditResource, AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { ChannelEncryptionService } from '../../domains/store/integrations/channels/channel-encryption.service';
import {
  VENDIX_WHATSAPP_DEFAULT_GRAPH_VERSION,
  VENDIX_WHATSAPP_DEFAULT_MONTHLY_LIMIT,
  VENDIX_WHATSAPP_DEFAULT_PRICE,
  VENDIX_WHATSAPP_SETTINGS_KEY,
} from '../vendix-whatsapp.constants';
import { UpdateVendixWhatsappConfigDto } from '../dto/vendix-whatsapp-admin.dto';
import { StoredVendixWhatsappConfig, readStoredVendixWhatsappConfig } from './vendix-whatsapp-config';

/** Configuración con los secretos descifrados en memoria. Nunca se registra. */
export interface VendixWhatsappRuntime {
  enabled: boolean;
  /** Interruptor general de las consultas por el chat. */
  assistant_enabled: boolean;
  /** Interruptor general de los cambios aprobados por el chat. */
  approvals_enabled: boolean;
  /** Tiene todo lo necesario para enviar y recibir. */
  configured: boolean;
  app_secret: string | null;
  verify_token: string | null;
  access_token: string | null;
  /** Aplicación de Meta: solo hace falta para subir el PDF de ejemplo. */
  app_id: string | null;
  waba_id: string | null;
  phone_number_id: string | null;
  display_phone_number: string | null;
  graph_version: string;
  default_monthly_limit: number;
  price_per_message: number;
}

const PLAIN_FIELDS = [
  'enabled',
  'assistant_enabled',
  'approvals_enabled',
  'app_id',
  'waba_id',
  'phone_number_id',
  'display_phone_number',
  'graph_version',
  'default_monthly_limit',
  'price_per_message',
] as const;
const SECRET_FIELDS = ['app_secret', 'verify_token', 'access_token'] as const;

@Injectable()
export class VendixWhatsappConfigService {
  private readonly logger = new Logger(VendixWhatsappConfigService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly encryption: ChannelEncryptionService,
    private readonly audit: AuditService,
  ) {}

  async runtime(): Promise<VendixWhatsappRuntime> {
    return this.toRuntime(await readStoredVendixWhatsappConfig(this.prisma));
  }

  private toRuntime(stored: StoredVendixWhatsappConfig): VendixWhatsappRuntime {
    const app_secret = this.decrypt(stored.app_secret_encrypted);
    const verify_token = this.decrypt(stored.verify_token_encrypted);
    const access_token = this.decrypt(stored.access_token_encrypted);
    return {
      enabled: stored.enabled === true,
      assistant_enabled: stored.assistant_enabled === true,
      approvals_enabled: stored.approvals_enabled === true,
      configured: Boolean(
        app_secret &&
          verify_token &&
          access_token &&
          stored.waba_id &&
          stored.phone_number_id &&
          stored.display_phone_number,
      ),
      app_secret,
      verify_token,
      access_token,
      app_id: stored.app_id ?? null,
      waba_id: stored.waba_id ?? null,
      phone_number_id: stored.phone_number_id ?? null,
      display_phone_number: stored.display_phone_number ?? null,
      graph_version: stored.graph_version ?? VENDIX_WHATSAPP_DEFAULT_GRAPH_VERSION,
      default_monthly_limit: stored.default_monthly_limit ?? VENDIX_WHATSAPP_DEFAULT_MONTHLY_LIMIT,
      price_per_message: stored.price_per_message ?? VENDIX_WHATSAPP_DEFAULT_PRICE,
    };
  }

  async masked() {
    const stored = await readStoredVendixWhatsappConfig(this.prisma);
    const runtime = this.toRuntime(stored);
    return {
      enabled: runtime.enabled,
      assistant_enabled: runtime.assistant_enabled,
      approvals_enabled: runtime.approvals_enabled,
      configured: runtime.configured,
      app_id: stored.app_id ?? null,
      waba_id: runtime.waba_id,
      phone_number_id: runtime.phone_number_id,
      display_phone_number: runtime.display_phone_number,
      graph_version: runtime.graph_version,
      default_monthly_limit: runtime.default_monthly_limit,
      price_per_message: runtime.price_per_message,
      app_secret_masked: mask(runtime.app_secret, stored.app_secret_encrypted),
      verify_token_masked: mask(runtime.verify_token, stored.verify_token_encrypted),
      access_token_masked: mask(runtime.access_token, stored.access_token_encrypted),
    };
  }

  async update(dto: UpdateVendixWhatsappConfigDto, user_id: number | null) {
    const previous = await readStoredVendixWhatsappConfig(this.prisma);
    const next: StoredVendixWhatsappConfig = { ...previous, updated_by_user_id: user_id };
    for (const field of PLAIN_FIELDS) {
      if (dto[field] !== undefined) Object.assign(next, { [field]: dto[field] });
    }
    for (const field of SECRET_FIELDS) {
      const value = dto[field];
      if (value !== undefined) next[`${field}_encrypted`] = this.encrypt(value);
    }

    if (next.phone_number_id && next.phone_number_id !== previous.phone_number_id) {
      await this.assertNotAStoreNumber(next.phone_number_id);
    }
    // Encendido sin los datos de Meta sería un canal que no puede enviar.
    if (next.enabled && !this.toRuntime(next).configured) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_CONFIGURED);
    }

    const value = next as unknown as Prisma.InputJsonValue;
    await this.prisma.platform_settings.upsert({
      where: { key: VENDIX_WHATSAPP_SETTINGS_KEY },
      create: {
        key: VENDIX_WHATSAPP_SETTINGS_KEY,
        value,
        description: 'WhatsApp propio de Vendix para el personal de las tiendas (QUI-1380)',
      },
      update: { value, updated_at: new Date() },
    });

    await this.auditUpdate(dto, previous, next, user_id);
    return this.masked();
  }

  /** El número de una tienda sigue siendo de la tienda (S1). */
  private async assertNotAStoreNumber(phone_number_id: string): Promise<void> {
    const taken = await this.prisma.social_channels.findFirst({
      where: { phone_number_id, status: { in: ['connected', 'error'] } },
      select: { id: true },
    });
    if (taken) throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NUMBER_IN_USE);
  }

  /** Los secretos quedan solo por nombre de campo, nunca por valor. */
  private async auditUpdate(
    dto: UpdateVendixWhatsappConfigDto,
    previous: StoredVendixWhatsappConfig,
    next: StoredVendixWhatsappConfig,
    user_id: number | null,
  ): Promise<void> {
    const changed = PLAIN_FIELDS.filter((f) => dto[f] !== undefined && previous[f] !== next[f]);
    const pick = (value: StoredVendixWhatsappConfig) =>
      Object.fromEntries(changed.map((f) => [f, value[f] ?? null]));
    try {
      await this.audit.log({
        userId: user_id ?? undefined,
        action: AuditAction.UPDATE,
        resource: AuditResource.SETTINGS,
        oldValues: pick(previous),
        newValues: pick(next),
        metadata: {
          key: VENDIX_WHATSAPP_SETTINGS_KEY,
          changed_fields: [...changed, ...SECRET_FIELDS.filter((f) => dto[f] !== undefined)],
        },
      });
    } catch (error) {
      this.logger.error(`Audit write failed: ${(error as Error).message}`);
    }
  }

  private encrypt(value: string): string {
    if (!this.encryption.isEnabled) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_ENCRYPTION_REQUIRED);
    }
    return this.encryption.encrypt(value);
  }

  private decrypt(value: string | null | undefined): string | null {
    if (!value) return null;
    try {
      return this.encryption.decrypt(value) || null;
    } catch {
      // Llave rotada: se trata como si faltara, el canal queda sin configurar.
      return null;
    }
  }
}

function mask(plain: string | null, stored: string | null | undefined): string | null {
  if (!stored) return null;
  return plain && plain.length > 8 ? `****${plain.slice(-4)}` : '****';
}
