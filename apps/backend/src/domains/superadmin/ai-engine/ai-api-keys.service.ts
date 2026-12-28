import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { AuditAction, AuditService } from '../../../common/audit/audit.service';
import { EncryptionService } from '../../../common/services/encryption.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { AIEngineService } from '../../../ai-engine/ai-engine.service';
import {
  aiKeyProviderOf,
  aiKeyProviders,
  openSavedKeyValue,
} from '../../../ai-engine/ai-config-security';
import { supportsDecisions } from '../../../ai-engine/classifier/classifier-client.service';
import { CreateAIApiKeyDto, UpdateAIApiKeyDto } from './dto/ai-api-key.dto';

export const AI_API_KEY_AUDIT_RESOURCE = 'ai_api_keys';

/** Free read of the key's own data: no model is called and nothing is charged. */
const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key';
/** What providers answer when the credential itself is the problem. */
const KEY_REJECTED =
  /\b401\b|unauthori[sz]ed|authentication|(invalid|incorrect|expired)\b.{0,20}\bapi[ _-]?key|api[ _-]?key\b.{0,20}\b(invalid|not valid|expired)/i;
const KEY_CHECK_TIMEOUT_MS = 8_000;

const MODEL_SELECT = {
  id: true,
  label: true,
  model_id: true,
  is_active: true,
} satisfies Prisma.ai_engine_configsSelect;

/** `value_encrypted` only tells whether it can be read: `toView` drops it. */
const KEY_SELECT = {
  id: true,
  name: true,
  provider: true,
  value_encrypted: true,
  last4: true,
  is_default: true,
  expires_at: true,
  last_tested_at: true,
  last_test_ok: true,
  value_updated_at: true,
  configs: {
    // The address fields tell which models really use the key.
    select: { ...MODEL_SELECT, provider: true, sdk_type: true, base_url: true },
    orderBy: [{ is_active: 'desc' }, { label: 'asc' }],
  },
} satisfies Prisma.ai_api_keysSelect;

type KeyRow = Prisma.ai_api_keysGetPayload<{ select: typeof KEY_SELECT }>;

export interface AIApiKeyView {
  id: number;
  name: string;
  provider: string;
  provider_label: string;
  last4: string | null;
  /** `unreadable`: this server cannot decrypt it, so no model is using it. */
  status: 'empty' | 'ok' | 'failed' | 'untested' | 'unreadable';
  is_default: boolean;
  /** `YYYY-MM-DD`. */
  expires_at: string | null;
  last_tested_at: Date | null;
  value_updated_at: Date | null;
  models: { id: number; label: string; model_id: string; is_active: boolean }[];
}

/** `ok: null` = the provider did not answer, so nothing is known. */
export interface AIApiKeyTest {
  ok: boolean | null;
  message: string;
}

export interface AIApiKeyResult {
  key: AIApiKeyView;
  test: AIApiKeyTest | null;
}

/**
 * Provider a model really calls. A decisions model without address goes to
 * OpenRouter whatever its SDK says.
 */
export function modelKeyProvider(config: {
  provider?: string | null;
  base_url?: string | null;
  sdk_type?: string | null;
  model_id?: string | null;
}): string | null {
  if (!config.base_url?.trim() && supportsDecisions(config.model_id ?? '')) {
    return 'openrouter';
  }
  return aiKeyProviderOf(config);
}

const providerLabel = (code: string): string =>
  aiKeyProviders().find((p) => p.code === code)?.label ?? code;

/** A saved key only travels to the provider it belongs to. */
export function assertKeyMatchesModel(
  key: { name: string; provider: string },
  model: Parameters<typeof modelKeyProvider>[0] & { label?: string | null },
): void {
  const provider = modelKeyProvider(model);
  if (provider === key.provider) return;
  if (!provider && !model.base_url?.trim()) {
    throw new VendixHttpException(
      ErrorCodes.AI_KEY_003,
      `El modelo${model.label ? ` «${model.label}»` : ''} no tiene dirección (URL base). ` +
        `Escríbela para poder usar la clave «${key.name}».`,
    );
  }
  throw new VendixHttpException(
    ErrorCodes.AI_KEY_003,
    `La clave «${key.name}» es de ${providerLabel(key.provider)} y el modelo` +
      `${model.label ? ` «${model.label}»` : ''} ` +
      `${provider ? `llama a ${providerLabel(provider)}` : 'no llama a un proveedor conocido'}. ` +
      'Escoge una clave del mismo proveedor.',
  );
}

const dateOnly = (value: Date | null): string | null =>
  value ? value.toISOString().slice(0, 10) : null;

const keyStatus = (row: KeyRow): AIApiKeyView['status'] => {
  if (!row.value_encrypted) return 'empty';
  try {
    openSavedKeyValue(row.value_encrypted);
  } catch {
    return 'unreadable';
  }
  if (row.last_test_ok === null) return 'untested';
  return row.last_test_ok ? 'ok' : 'failed';
};

const toView = (row: KeyRow): AIApiKeyView => ({
  id: row.id,
  name: row.name,
  provider: row.provider,
  provider_label: providerLabel(row.provider),
  last4: row.last4,
  status: keyStatus(row),
  is_default: row.is_default,
  expires_at: dateOnly(row.expires_at),
  last_tested_at: row.last_tested_at,
  value_updated_at: row.value_updated_at,
  models: row.configs.map(({ id, label, model_id, is_active }) => ({
    id,
    label,
    model_id,
    is_active,
  })),
});

/**
 * QUI-1479 — keys saved once and connected to many models. A saved key is a
 * container: its value changes and every connected model follows, because the
 * engine reads it through `resolveConfigApiKey` and `reloadConfigurations`
 * reaches the API and the worker.
 */
@Injectable()
export class AIApiKeysService {
  private readonly logger = new Logger(AIApiKeysService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly audit: AuditService,
    private readonly aiEngine: AIEngineService,
    private readonly encryption: EncryptionService,
  ) {}

  async list() {
    const rows = await this.prisma.ai_api_keys.findMany({
      select: KEY_SELECT,
      orderBy: [{ is_default: 'desc' }, { name: 'asc' }],
    });
    return {
      keys: rows.map(toView),
      providers: aiKeyProviders().map(({ code, label, host, sdk }) => ({
        code,
        label,
        host,
        sdk: sdk ?? null,
      })),
    };
  }

  /** Models that may use the key, with the one each uses today. */
  async listModels(id: number) {
    const key = await this.load(id);
    const rows = await this.prisma.ai_engine_configs.findMany({
      select: {
        ...MODEL_SELECT,
        provider: true,
        sdk_type: true,
        base_url: true,
        api_key_id: true,
        api_key_ref: true,
        saved_key: { select: { name: true } },
      },
      orderBy: [{ is_active: 'desc' }, { label: 'asc' }],
    });
    return rows
      .filter((row) => modelKeyProvider(row) === key.provider)
      .map((row) => ({
        id: row.id,
        label: row.label,
        model_id: row.model_id,
        is_active: row.is_active,
        connected: row.api_key_id === id,
        /** Name of the saved key it uses today, if any. */
        current_key_name: row.saved_key?.name ?? null,
        /** It has a key written on it; it is kept, unused. */
        has_own_key: !!row.api_key_ref,
      }));
  }

  async create(
    dto: CreateAIApiKeyDto,
    userId: number | null,
  ): Promise<AIApiKeyResult> {
    if (!aiKeyProviders().some((p) => p.code === dto.provider)) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Escoge un proveedor de la lista.',
      );
    }
    await this.assertNameFree(dto.name);
    const value = await this.prepareValue(
      dto.provider,
      dto.api_key,
      dto.expires_at,
    );
    const hasDefault = await this.prisma.ai_api_keys.findFirst({
      where: { provider: dto.provider, is_default: true },
      select: { id: true },
    });
    const row = await this.write(() =>
      this.prisma.ai_api_keys.create({
        data: {
          name: dto.name,
          provider: dto.provider,
          is_default: !hasDefault,
          ...value.data,
        },
        select: KEY_SELECT,
      }),
    );
    const key = toView(row);
    await this.log(AuditAction.CREATE, key, userId);
    return { key, test: value.test };
  }

  async update(
    id: number,
    dto: UpdateAIApiKeyDto,
    userId: number | null,
  ): Promise<AIApiKeyResult> {
    const before = await this.load(id);
    if (dto.name && dto.name !== before.name) {
      await this.assertNameFree(dto.name, id);
    }

    const data: Prisma.ai_api_keysUpdateInput = { updated_at: new Date() };
    if (dto.name) data.name = dto.name;
    let test: AIApiKeyTest | null = null;
    if (dto.api_key !== undefined) {
      const value = await this.prepareValue(
        before.provider,
        dto.api_key,
        dto.expires_at,
      );
      Object.assign(data, value.data);
      test = value.test;
    } else if (dto.expires_at !== undefined) {
      data.expires_at = dto.expires_at ? new Date(dto.expires_at) : null;
    }
    if (dto.is_default) data.is_default = true;

    const row = await this.write<KeyRow>(() =>
      this.prisma.$transaction(
        async (tx: Prisma.TransactionClient): Promise<KeyRow> => {
          if (dto.is_default) {
            await tx.ai_api_keys.updateMany({
              where: {
                provider: before.provider,
                is_default: true,
                id: { not: id },
              },
              data: { is_default: false },
            });
          }
          return tx.ai_api_keys.update({
            where: { id },
            data,
            select: KEY_SELECT,
          });
        },
      ),
    );
    if (dto.api_key !== undefined) await this.aiEngine.reloadConfigurations();

    const key = toView(row);
    await this.log(AuditAction.UPDATE, key, userId, toView(before));
    return { key, test };
  }

  async assign(
    id: number,
    configIds: number[],
    userId: number | null,
  ): Promise<AIApiKeyResult> {
    const before = await this.load(id);
    const models = await this.prisma.ai_engine_configs.findMany({
      where: { id: { in: configIds } },
      select: { ...MODEL_SELECT, provider: true, sdk_type: true, base_url: true },
    });
    if (models.length !== configIds.length) {
      throw new VendixHttpException(
        ErrorCodes.AI_CONFIG_001,
        'Uno de los modelos ya no existe. Actualiza la página e intenta de nuevo.',
      );
    }
    for (const model of models) assertKeyMatchesModel(before, model);

    await this.prisma.ai_engine_configs.updateMany({
      where: { id: { in: configIds } },
      data: { api_key_id: id, updated_at: new Date() },
    });
    await this.aiEngine.reloadConfigurations();

    const key = toView(await this.load(id));
    await this.log(AuditAction.UPDATE, key, userId, toView(before));
    return { key, test: null };
  }

  async test(id: number): Promise<AIApiKeyResult> {
    const before = await this.load(id);
    const stored = await this.prisma.ai_api_keys.findUnique({
      where: { id },
      select: { value_encrypted: true },
    });
    if (!stored?.value_encrypted) {
      return {
        key: toView(before),
        test: {
          ok: null,
          message:
            'Esta clave está vacía. Usa «Cambiar clave» para pegar su valor.',
        },
      };
    }
    let value: string;
    try {
      value = openSavedKeyValue(stored.value_encrypted);
    } catch {
      throw new VendixHttpException(
        ErrorCodes.AI_KEY_002,
        'No se pudo leer la clave guardada en este servidor. Pégala de nuevo con «Cambiar clave».',
      );
    }

    const check =
      before.provider === 'openrouter'
        ? await this.checkOpenRouter(value)
        : await this.testThroughModel(before, value);
    if (check.ok !== null) {
      // Only if the value is still the one tested.
      await this.prisma.ai_api_keys.updateMany({
        where: { id, value_encrypted: stored.value_encrypted },
        data: {
          last_tested_at: new Date(),
          last_test_ok: check.ok,
          ...(check.expiresAt ? { expires_at: new Date(check.expiresAt) } : {}),
        },
      });
    }
    return {
      key: toView(await this.load(id)),
      test: { ok: check.ok, message: check.message },
    };
  }

  async remove(id: number, userId: number | null): Promise<void> {
    const before = await this.load(id);
    this.assertUnused(before);
    try {
      await this.prisma.ai_api_keys.delete({ where: { id } });
    } catch (error) {
      // A model was connected in between: the foreign key refuses the delete.
      if ((error as { code?: string })?.code === 'P2003') {
        this.assertUnused(await this.load(id));
      }
      throw error;
    }
    await this.log(AuditAction.DELETE, null, userId, toView(before));
  }

  // ---------------------------------------------------------------------------

  private assertUnused(key: KeyRow): void {
    if (!key.configs.length) return;
    throw new VendixHttpException(
      ErrorCodes.AI_KEY_004,
      `La clave «${key.name}» está en uso en: ${key.configs
        .map((model) => model.label)
        .join(', ')}. Cámbiala en esos modelos antes de eliminarla.`,
    );
  }

  private async load(id: number): Promise<KeyRow> {
    const row = await this.prisma.ai_api_keys.findUnique({
      where: { id },
      select: KEY_SELECT,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.AI_KEY_001);
    return row;
  }

  private async assertNameFree(name: string, exceptId?: number): Promise<void> {
    const clash = await this.prisma.ai_api_keys.findFirst({
      where: {
        name: { equals: name, mode: 'insensitive' },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (clash) this.throwConflict();
  }

  private throwConflict(): never {
    throw new VendixHttpException(
      ErrorCodes.SYS_CONFLICT_001,
      'Ya hay una clave guardada con ese nombre. Usa otro.',
    );
  }

  /** The unique indexes decide when two people save at the same time. */
  private async write<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'Otra persona cambió las claves al mismo tiempo. Actualiza la página e intenta de nuevo.',
      );
    }
  }

  /** Columns of a new value. A value the provider rejects is never stored. */
  private async prepareValue(
    provider: string,
    value: string | null | undefined,
    expiresAt: string | null | undefined,
  ) {
    if (!value) {
      return {
        data: {
          value_encrypted: null,
          last4: null,
          value_updated_at: null,
          last_tested_at: null,
          last_test_ok: null,
          expires_at: expiresAt ? new Date(expiresAt) : null,
        },
        test: null,
      };
    }
    if (
      process.env.NODE_ENV === 'production' &&
      this.encryption.isUsingFallbackKey()
    ) {
      throw new VendixHttpException(ErrorCodes.AI_KEY_002);
    }

    const check =
      provider === 'openrouter' ? await this.checkOpenRouter(value) : null;
    if (check?.ok === false) {
      throw new VendixHttpException(
        ErrorCodes.AI_KEY_005,
        `${check.message} No se guardó: sigue la anterior.`,
      );
    }
    const now = new Date();
    const expires = check?.expiresAt ?? expiresAt;
    return {
      data: {
        value_encrypted: this.encryption.encrypt(value),
        last4: value.slice(-4),
        value_updated_at: now,
        last_tested_at: check?.ok ? now : null,
        last_test_ok: check?.ok ? true : null,
        expires_at: expires ? new Date(expires) : null,
      },
      test: check && { ok: check.ok, message: check.message },
    };
  }

  private async checkOpenRouter(
    value: string,
  ): Promise<AIApiKeyTest & { expiresAt?: string }> {
    const unknown = {
      ok: null,
      message:
        'OpenRouter no respondió, así que la clave quedó sin probar. Intenta «Probar» en unos minutos.',
    };
    try {
      const response = await globalThis.fetch(OPENROUTER_KEY_URL, {
        headers: { Authorization: `Bearer ${value}` },
        redirect: 'error',
        signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
      });
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          message:
            'OpenRouter rechazó la clave: está mal copiada, vencida o desactivada.',
        };
      }
      if (!response.ok) return unknown;
      const body = (await response.json()) as {
        data?: { expires_at?: unknown; is_management_key?: unknown };
      };
      if (!body?.data) return unknown;
      if (body.data.is_management_key === true) {
        return {
          ok: false,
          message:
            'Esa es una clave de administración de OpenRouter y no sirve para usar modelos.',
        };
      }
      const expiresAt = this.bogotaDate(body.data.expires_at);
      return {
        ok: true,
        message: 'La clave funciona.',
        ...(expiresAt ? { expiresAt } : {}),
      };
    } catch (error) {
      // Only the kind of failure: a message could repeat the request.
      this.logger.warn(
        `OpenRouter key check failed: ${(error as Error)?.name ?? 'unknown'}`,
      );
      return unknown;
    }
  }

  /**
   * Other providers have no free check: one connected model answers for all.
   * It must be one that uses this key: a model that calls another address
   * answers with its own key and would prove nothing about this one.
   * Only a rejected credential counts against the key; a retired model, a rate
   * limit or an outage says nothing about it.
   */
  private async testThroughModel(
    key: KeyRow,
    value: string,
  ): Promise<AIApiKeyTest & { expiresAt?: string }> {
    const model = key.configs.find(
      (config) => modelKeyProvider(config) === key.provider,
    );
    if (!model) {
      return {
        ok: null,
        message: `Conecta un modelo de ${providerLabel(key.provider)} para poder probar esta clave.`,
      };
    }
    const result = await this.aiEngine.testProvider(model.id);
    const message = (result.message ?? '').split(value).join('••••');
    if (result.success) return { ok: true, message: `${model.label}: ${message}` };
    return KEY_REJECTED.test(message)
      ? { ok: false, message: `${model.label}: ${message}` }
      : {
          ok: null,
          message: `No se pudo comprobar la clave: falló el modelo «${model.label}». ${message}`,
        };
  }

  private bogotaDate(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  }

  private async log(
    action: AuditAction,
    after: AIApiKeyView | null,
    userId: number | null,
    before?: AIApiKeyView,
  ): Promise<void> {
    await this.audit.log({
      userId: userId ?? undefined,
      action,
      resource: AI_API_KEY_AUDIT_RESOURCE,
      resourceId: (after ?? before)!.id,
      ...(before ? { oldValues: before } : {}),
      ...(after ? { newValues: after } : {}),
    });
  }
}
