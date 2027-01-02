import {
  IsString,
  IsOptional,
  IsBoolean,
  IsNotEmpty,
  IsIn,
  IsInt,
  IsUrl,
  IsObject,
  MaxLength,
  Min,
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import {
  AIModelType,
  SdkType,
} from '../../../../ai-engine/interfaces/ai-provider.interface';
import {
  aiEngineAllowedHosts,
  checkAiBaseUrl,
} from '../../../../ai-engine/ai-config-security';

/**
 * Must stay in step with the `switch` in `AIEngineService.initializeProvider`.
 *
 * An accepted value the switch does not know logs a warning at load time and
 * silently registers no provider, so the row saves cleanly and every call
 * against it fails later with "no provider configured" — far from the field that
 * caused it.
 */
export const AI_SDK_TYPES: readonly SdkType[] = [
  'openai_compatible',
  'anthropic_compatible',
  'minimax_t2a',
  'gemini_tts',
] as const;

export const AI_MODEL_TYPES: readonly AIModelType[] = [
  'text',
  'image',
  'embedding',
  'audio',
  'video',
  'rerank',
  'speech',
  'transcription',
] as const;

export const AI_IMAGE_GENERATION_MODES = [
  'auto',
  'chat_completions',
  'images_api',
  'standard',
] as const;

export type AIImageGenerationMode =
  (typeof AI_IMAGE_GENERATION_MODES)[number];

/**
 * Settings keys managed by the superadmin config modal and type-checked on
 * write. Embeddings (B.2, CP-embeddings-openrouter) are consumed by
 * OpenAICompatibleProvider `settings?.embedding_model` /
 * `settings?.encoding_format`; the image keys drive its transport routing;
 * `capabilities` lists the extra model types of a multimodal config beyond
 * its primary `model_type` column (displayed as the Multimodal badge).
 *
 * `settings` stays an open bag: any other key (thinking, pricing,
 * temperature, ...) passes through to storage untouched. A strict nested
 * DTO would 400/strip those keys under the global `forbidNonWhitelisted`
 * pipe (FB-01), so only the known keys are type-checked, and only when
 * present.
 */
export const AI_CONTEXT_WINDOW_MIN_TOKENS = 1024;
export const AI_CONTEXT_WINDOW_MAX_TOKENS = 2_000_000;

export interface AIConfigSettings {
  context_window_tokens?: number;
  embedding_model?: string;
  dimensions?: number;
  encoding_format?: string;
  image_generation_mode?: AIImageGenerationMode;
  image_model?: string;
  capabilities?: AIModelType[];
  [key: string]: any;
}

function isNonEmptyString(value: unknown, maxLength: number): boolean {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= maxLength
  );
}

function isCapabilitiesArray(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) {
    return false;
  }
  const seen = new Set<unknown>();
  for (const entry of value) {
    if (
      typeof entry !== 'string' ||
      !(AI_MODEL_TYPES as readonly unknown[]).includes(entry) ||
      seen.has(entry)
    ) {
      return false;
    }
    seen.add(entry);
  }
  return true;
}

@ValidatorConstraint({ name: 'AIConfigSettingsKeys', async: false })
export class AIConfigSettingsKeysConstraint
  implements ValidatorConstraintInterface
{
  validate(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return false;
    const settings = value as Record<string, unknown>;
    if (
      settings.context_window_tokens !== undefined &&
      (typeof settings.context_window_tokens !== 'number' ||
        !Number.isInteger(settings.context_window_tokens) ||
        settings.context_window_tokens < AI_CONTEXT_WINDOW_MIN_TOKENS ||
        settings.context_window_tokens > AI_CONTEXT_WINDOW_MAX_TOKENS)
    ) {
      return false;
    }
    if (
      settings.embedding_model !== undefined &&
      !isNonEmptyString(settings.embedding_model, 255)
    ) {
      return false;
    }
    // FB-02: dimensions must stay a JSON number (e.g. 1536), never the
    // string a text input would send — the provider forwards it as-is.
    if (
      settings.dimensions !== undefined &&
      (typeof settings.dimensions !== 'number' ||
        !Number.isInteger(settings.dimensions) ||
        settings.dimensions < 1)
    ) {
      return false;
    }
    if (
      settings.encoding_format !== undefined &&
      !isNonEmptyString(settings.encoding_format, 50)
    ) {
      return false;
    }
    if (
      settings.image_generation_mode !== undefined &&
      !(AI_IMAGE_GENERATION_MODES as readonly unknown[]).includes(
        settings.image_generation_mode,
      )
    ) {
      return false;
    }
    if (
      settings.image_model !== undefined &&
      !isNonEmptyString(settings.image_model, 255)
    ) {
      return false;
    }
    if (
      settings.capabilities !== undefined &&
      !isCapabilitiesArray(settings.capabilities)
    ) {
      return false;
    }
    return true;
  }

  defaultMessage(args: ValidationArguments): string {
    return (
      `${args.property} has an invalid key: context_window_tokens must be ` +
      `an integer between ${AI_CONTEXT_WINDOW_MIN_TOKENS} and ` +
      `${AI_CONTEXT_WINDOW_MAX_TOKENS}, embedding_model and ` +
      `encoding_format must be non-empty strings, dimensions must be a ` +
      `positive integer, image_generation_mode must be one of ` +
      `${AI_IMAGE_GENERATION_MODES.join(', ')}, image_model must be a ` +
      `non-empty string, capabilities must be an array of 1-8 unique ` +
      `model types`
    );
  }
}

export function IsAIConfigSettings(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'IsAIConfigSettings',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: AIConfigSettingsKeysConstraint,
    });
  };
}

/**
 * SSRF guard (B2, PR #1428): a provider `base_url` receives the config key as
 * `Bearer`, so it may only name an allowed public provider host over https
 * (see `checkAiBaseUrl`). IP literals, `localhost`, `.internal` and other
 * private names are rejected; the deployment may extend the host list with
 * `AI_ENGINE_ALLOWED_HOSTS`, never the row.
 */
@ValidatorConstraint({ name: 'AllowedAIBaseUrl', async: false })
export class AllowedAIBaseUrlConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    if (typeof value !== 'string') return false;
    return checkAiBaseUrl(value, aiEngineAllowedHosts()).ok;
  }

  defaultMessage(args: ValidationArguments): string {
    const value = typeof args.value === 'string' ? args.value : '';
    const check = checkAiBaseUrl(value, aiEngineAllowedHosts());
    const reason = check.ok ? 'invalid' : check.reason;
    return (
      `${args.property} is not allowed (${reason}): use https on one of ` +
      `${aiEngineAllowedHosts().join(', ')}`
    );
  }
}

export function IsAllowedAIBaseUrl(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'IsAllowedAIBaseUrl',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: AllowedAIBaseUrlConstraint,
    });
  };
}

export class CreateAIConfigDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  provider: string;

  @IsString()
  @IsNotEmpty()
  @IsIn(AI_SDK_TYPES)
  sdk_type: SdkType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  label: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  model_id: string;

  @IsOptional()
  @IsString()
  @IsUrl({ require_tld: false }, { message: 'base_url must be a valid URL' })
  @IsAllowedAIBaseUrl()
  @MaxLength(500)
  base_url?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  api_key_ref?: string;

  /** Saved key (`ai_api_keys`) the model uses; `null` = its own key. */
  @IsOptional()
  @IsInt()
  @Min(1)
  api_key_id?: number | null;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsString()
  @IsIn(AI_MODEL_TYPES)
  model_type?: AIModelType;

  @IsOptional()
  @IsObject()
  @IsAIConfigSettings()
  settings?: AIConfigSettings;
}
