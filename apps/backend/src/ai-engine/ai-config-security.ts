import { Logger } from '@nestjs/common';
import { isIP } from 'net';
import { EncryptionService } from '../common/services/encryption.service';

/**
 * Security rules shared by every consumer of `ai_engine_configs`: the engine
 * providers, the superadmin DTO and the Vex classifier. One semantics per
 * column, so a row means the same thing wherever it is read.
 */

/**
 * Local event: the engine re-read its models (a model or a saved key changed,
 * in this process or in another one). Caches of resolved keys drop on it.
 */
export const AI_CONFIGURATIONS_RELOADED = 'ai.configurations.reloaded';

const logger = new Logger('AiConfigSecurity');
/** Stateless: reads its master key from the environment on every call. */
const encryption = new EncryptionService();

/**
 * Providers a saved key (`ai_api_keys.provider`) may belong to. A key is tied
 * to the HOST it is sent to, never to the free-text label of the model.
 * `sdk` marks where a model without `base_url` goes for that SDK.
 */
export const AI_KEY_PROVIDERS: ReadonlyArray<{
  code: string;
  label: string;
  host: string;
  sdk?: string;
}> = [
  { code: 'openrouter', label: 'OpenRouter', host: 'openrouter.ai' },
  { code: 'openai', label: 'OpenAI', host: 'api.openai.com', sdk: 'openai_compatible' },
  { code: 'anthropic', label: 'Anthropic', host: 'api.anthropic.com', sdk: 'anthropic_compatible' },
  { code: 'gemini', label: 'Google Gemini', host: 'generativelanguage.googleapis.com', sdk: 'gemini_tts' },
  { code: 'minimax', label: 'MiniMax', host: 'api.minimax.io', sdk: 'minimax_t2a' },
  { code: 'deepseek', label: 'DeepSeek', host: 'api.deepseek.com' },
];

/** `AI_KEY_PROVIDERS` plus the hosts this deployment allows (code = host). */
export function aiKeyProviders(): Array<(typeof AI_KEY_PROVIDERS)[number]> {
  const known = new Set(AI_KEY_PROVIDERS.map((p) => p.host));
  return [
    ...AI_KEY_PROVIDERS,
    ...aiEngineAllowedHosts()
      .filter((host) => !known.has(host))
      .map((host) => ({ code: host, label: host, host })),
  ];
}

/**
 * Provider code of the address a model calls, or `null` when the address is
 * not one a saved key may be sent to.
 *
 * Without address, an `openai_compatible` model labelled OpenRouter calls two
 * hosts: text goes to OpenAI (SDK default) and images, voice and video to
 * OpenRouter (`OpenAICompatibleProvider.getApiRootBaseUrl`). No saved key fits
 * both, so it gets none until its address is written.
 */
export function aiKeyProviderOf(target: {
  provider?: string | null;
  base_url?: string | null;
  sdk_type?: string | null;
}): string | null {
  const baseUrl = target.base_url?.trim();
  if (!baseUrl) {
    if (
      target.sdk_type === 'openai_compatible' &&
      target.provider?.toLowerCase().includes('openrouter')
    ) {
      return null;
    }
    return AI_KEY_PROVIDERS.find((p) => p.sdk && p.sdk === target.sdk_type)?.code ?? null;
  }
  const check = checkAiBaseUrl(baseUrl, aiEngineAllowedHosts());
  if (!check.ok) return null;
  const host = normalizeHost(check.url.hostname);
  return AI_KEY_PROVIDERS.find((p) => p.host === host)?.code ?? host;
}

/**
 * Include for every query whose row ends in `resolveConfigApiKey`. Never
 * return a row read with it in a response.
 */
export const AI_CONFIG_KEY_INCLUDE = {
  saved_key: { select: { id: true, provider: true, value_encrypted: true } },
} as const;

export interface AiConfigKeySource {
  provider?: string | null;
  sdk_type?: string | null;
  base_url?: string | null;
  api_key_ref?: string | null;
  api_key_id?: number | null;
  saved_key?: {
    id: number;
    provider: string;
    value_encrypted: string | null;
  } | null;
}

/** Opens the value of a saved key. Throws when it cannot be read. */
export function openSavedKeyValue(valueEncrypted: string): string {
  return encryption.decrypt(valueEncrypted);
}

/** Value of the saved key connected to a model, or '' when it does not apply. */
function savedKeyOf(config: AiConfigKeySource, destination?: string): string {
  const saved = config.saved_key;
  if (!saved) {
    if (config.api_key_id) {
      logger.error(
        `Saved AI key ${config.api_key_id} was not loaded with its model: the query lacks AI_CONFIG_KEY_INCLUDE`,
      );
    }
    return '';
  }
  if (!saved.value_encrypted) return '';
  const provider = aiKeyProviderOf(
    destination ? { base_url: destination } : config,
  );
  if (provider !== saved.provider) {
    logger.warn(
      `Saved AI key ${saved.id} (${saved.provider}) ignored: the model calls ${provider ?? 'an address that is not allowed'}`,
    );
    return '';
  }
  try {
    return openSavedKeyValue(saved.value_encrypted).trim();
  } catch {
    logger.error(`Saved AI key ${saved.id} could not be read; using the model's own key`);
    return '';
  }
}

/**
 * The only place that decides which key a model uses:
 *
 *   1. the saved key it is connected to, when it has a value and belongs to
 *      the provider being called;
 *   2. the key written on the model (`api_key_ref`, the literal key);
 *   3. the deployment variable `AI_<PROVIDER>_API_KEY` (the name is fixed by
 *      that template, never taken from the row).
 *
 * `destination` is the address actually called when the caller does not use
 * the model's `base_url` / SDK default (the classifiers default to OpenRouter).
 */
export function resolveConfigApiKey(
  config: AiConfigKeySource,
  lookup: (name: string) => string | undefined,
  destination?: string,
): string {
  const saved = savedKeyOf(config, destination);
  if (saved) return saved;
  if (config.api_key_ref) return config.api_key_ref;
  const provider = (config.provider ?? '').toUpperCase().replace(/\s+/g, '_');
  if (!provider) return '';
  return lookup(`AI_${provider}_API_KEY`) || '';
}

/**
 * Hosts an `ai_engine_configs.base_url` may point to: OpenRouter and the
 * providers the engine already ships adapters/defaults for. The deployment
 * (not the row) may add exact hostnames with `AI_ENGINE_ALLOWED_HOSTS`
 * (comma-separated). Private and internal names are rejected even if listed.
 */
export const AI_ENGINE_DEFAULT_ALLOWED_HOSTS: readonly string[] = [
  'openrouter.ai',
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.minimax.io',
  'api.deepseek.com',
];

export function aiEngineAllowedHosts(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const extra = (env.AI_ENGINE_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => normalizeHost(host))
    .filter(Boolean);
  return [...new Set([...AI_ENGINE_DEFAULT_ALLOWED_HOSTS, ...extra])];
}

export type BaseUrlRejection =
  | 'invalid_url'
  | 'not_https'
  | 'credentials_in_url'
  | 'non_default_port'
  | 'ip_literal'
  | 'internal_host'
  | 'host_not_allowed';

export type BaseUrlCheck =
  | { ok: true; url: URL }
  | { ok: false; reason: BaseUrlRejection };

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

const INTERNAL_SUFFIXES = ['.localhost', '.internal', '.local', '.localdomain', '.lan', '.home.arpa'];

/**
 * SSRF guard for a provider `base_url`: https only, default port, no
 * credentials, no IP literal (WHATWG `URL` already normalizes decimal/hex
 * forms such as `https://2852039166`), no `localhost`/internal suffix, and the
 * exact hostname must be in `allowed`. No DNS resolution: the allowlist only
 * holds public provider names.
 */
export function checkAiBaseUrl(
  raw: string,
  allowed: readonly string[],
): BaseUrlCheck {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'not_https' };
  if (url.username || url.password)
    return { ok: false, reason: 'credentials_in_url' };
  if (url.port && url.port !== '443')
    return { ok: false, reason: 'non_default_port' };
  const host = normalizeHost(url.hostname.replace(/^\[|\]$/g, ''));
  if (isIP(host)) return { ok: false, reason: 'ip_literal' };
  if (
    host === 'localhost' ||
    !host.includes('.') ||
    INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))
  )
    return { ok: false, reason: 'internal_host' };
  if (!allowed.map(normalizeHost).includes(host))
    return { ok: false, reason: 'host_not_allowed' };
  return { ok: true, url };
}
