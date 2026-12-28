/** API Keys guardadas (QUI-1479). La clave completa nunca llega al navegador. */
export type AiApiKeyStatus =
  | 'empty'
  | 'ok'
  | 'failed'
  | 'untested'
  /** El servidor no puede leerla: ningún modelo la está usando. */
  | 'unreadable';

export interface AiApiKey {
  id: number;
  name: string;
  provider: string;
  provider_label: string;
  last4: string | null;
  status: AiApiKeyStatus;
  is_default: boolean;
  /** `YYYY-MM-DD`. */
  expires_at: string | null;
  last_tested_at: string | null;
  value_updated_at: string | null;
  models: { id: number; label: string; model_id: string; is_active: boolean }[];
}

export interface AiApiKeyProvider {
  code: string;
  label: string;
  host: string;
  /** SDK que llama a este proveedor cuando el modelo no tiene URL. */
  sdk: string | null;
}

export interface AiApiKeyList {
  keys: AiApiKey[];
  providers: AiApiKeyProvider[];
}

/** `ok: null` = el proveedor no respondió. */
export interface AiApiKeyResult {
  key: AiApiKey;
  test: { ok: boolean | null; message: string } | null;
}

/** Modelo que puede usar una clave y la que usa hoy. */
export interface AiApiKeyModel {
  id: number;
  label: string;
  model_id: string;
  is_active: boolean;
  connected: boolean;
  current_key_name: string | null;
  has_own_key: boolean;
}

export interface AiApiKeyWriteDto {
  name?: string;
  provider?: string;
  /** `null` la vacía. */
  api_key?: string | null;
  expires_at?: string | null;
  is_default?: boolean;
}

/** «••••1234», o «Vacía». */
export function maskedKey(key: Pick<AiApiKey, 'last4'>): string {
  return key.last4 ? `••••${key.last4}` : 'Vacía';
}

/**
 * Proveedor al que llama un modelo, por su dirección. Espejo de
 * `modelKeyProvider` del backend, que es quien valida.
 */
export function providerOfModel(
  model: {
    provider?: string;
    base_url?: string | null;
    sdk_type?: string;
    model_id?: string;
  },
  providers: AiApiKeyProvider[],
): AiApiKeyProvider | null {
  const baseUrl = model.base_url?.trim();
  if (!baseUrl) {
    const code = model.model_id?.startsWith('typesafe/') ? 'openrouter' : null;
    // Sin dirección, un modelo «OpenRouter» llama a dos proveedores distintos.
    if (
      !code &&
      model.sdk_type === 'openai_compatible' &&
      model.provider?.toLowerCase().includes('openrouter')
    ) {
      return null;
    }
    return (
      providers.find((p) =>
        code ? p.code === code : !!p.sdk && p.sdk === model.sdk_type,
      ) ?? null
    );
  }
  try {
    const { hostname, protocol } = new URL(baseUrl);
    if (protocol !== 'https:') return null;
    return providers.find((p) => p.host === hostname.toLowerCase()) ?? null;
  } catch {
    return null;
  }
}
