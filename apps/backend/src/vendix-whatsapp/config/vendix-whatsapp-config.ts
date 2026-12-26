import { VENDIX_WHATSAPP_SETTINGS_KEY } from '../vendix-whatsapp.constants';

/** Valor guardado en `platform_settings`. Los secretos, cifrados. */
export interface StoredVendixWhatsappConfig {
  /** Interruptor general. Sin fila, apagado. */
  enabled?: boolean;
  /** Consultas por el chat en todas las tiendas. Sin valor, apagadas. */
  assistant_enabled?: boolean;
  /** Aprobar cambios por el chat en todas las tiendas. Sin valor, apagado. */
  approvals_enabled?: boolean;
  app_id?: string | null;
  app_secret_encrypted?: string | null;
  verify_token_encrypted?: string | null;
  access_token_encrypted?: string | null;
  waba_id?: string | null;
  phone_number_id?: string | null;
  /** E.164: a dónde escribe la persona para conectar su celular. */
  display_phone_number?: string | null;
  graph_version?: string | null;
  default_monthly_limit?: number;
  price_per_message?: number;
  updated_by_user_id?: number | null;
}

export interface PlatformSettingsReader {
  platform_settings: {
    findUnique(args: { where: { key: string } }): Promise<{ value?: unknown } | null>;
  };
}

export async function readStoredVendixWhatsappConfig(
  prisma: PlatformSettingsReader,
): Promise<StoredVendixWhatsappConfig> {
  const row = await prisma.platform_settings.findUnique({
    where: { key: VENDIX_WHATSAPP_SETTINGS_KEY },
  });
  const value = row?.value;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as StoredVendixWhatsappConfig)
    : {};
}

/**
 * Identificador en Meta del número de Vendix, o `null` sin configurar. La
 * entrada de las tiendas descarta sus eventos y ninguna tienda puede
 * conectarlo.
 */
export async function vendixWhatsappPhoneNumberId(
  prisma: PlatformSettingsReader,
): Promise<string | null> {
  return (await readStoredVendixWhatsappConfig(prisma)).phone_number_id?.trim() || null;
}
