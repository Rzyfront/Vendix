import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { EncryptionService } from '../../../common/services/encryption.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import type { ApiKeyPrincipal } from '../../store/integrations/api-keys/api-key-auth.service';
import {
  DnsResolver,
  WEBHOOK_URL_MAX_LENGTH,
  WebhookUrlError,
  assertWebhookUrl,
  resolveAndVet,
} from '../../store/workflows/webhooks/webhook-url-policy';
import { validationError } from '../fiscal/api-v1-validation';
import {
  API_V1_WEBHOOK_DELIVERIES_MAX,
  API_V1_WEBHOOK_MAX_ACTIVE,
  API_V1_WEBHOOK_SECRET_PREFIX,
} from './api-v1-webhook.constants';
import {
  V1CreateWebhookDto,
  V1UpdateWebhookDto,
} from './api-v1-webhook.dto';

type Principal = Pick<
  ApiKeyPrincipal,
  'store_id' | 'organization_id' | 'environment' | 'api_key_id'
>;

/** Never select the encrypted secret here: only the dispatcher reads it. */
const PUBLIC_SELECT = {
  id: true,
  environment: true,
  url: true,
  event_types: true,
  is_active: true,
  description: true,
  secret_hint: true,
  created_at: true,
  updated_at: true,
} as const;

const DELIVERY_SELECT = {
  id: true,
  event_id: true,
  event_type: true,
  status: true,
  attempts: true,
  status_code: true,
  last_error: true,
  next_attempt_at: true,
  last_attempt_at: true,
  delivered_at: true,
  attempt_log: true,
  created_at: true,
} as const;

/** Public shape of a subscription (a contract: fields are only added). */
export interface V1WebhookSubscription {
  id: number;
  environment: string;
  test: boolean;
  url: string;
  events: string[];
  is_active: boolean;
  description: string | null;
  /** `whsec_…` + last 4 characters; the secret itself is never returned again. */
  secret_hint: string;
  created_at: string;
  updated_at: string;
}

function toPublic(row: {
  id: number;
  environment: string;
  url: string;
  event_types: string[];
  is_active: boolean;
  description: string | null;
  secret_hint: string;
  created_at: Date;
  updated_at: Date;
}): V1WebhookSubscription {
  return {
    id: row.id,
    environment: row.environment,
    test: row.environment === 'test',
    url: row.url,
    events: row.event_types,
    is_active: row.is_active,
    description: row.description,
    secret_hint: `${API_V1_WEBHOOK_SECRET_PREFIX}…${row.secret_hint}`,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** `whsec_` + 32 random bytes, base64url. Shown once. */
export function generateV1WebhookSecret(): string {
  return `${API_V1_WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/**
 * `/v1/webhooks`: subscriptions of the key's store AND environment. Every
 * query filters by both (on top of the scoped client), so a store never sees,
 * edits nor receives another store's subscriptions, and a test key never
 * touches live ones (404, as for documents).
 */
@Injectable()
export class ApiV1WebhooksService {
  /** Replaced in tests. */
  resolver?: DnsResolver;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly encryption: EncryptionService,
  ) {}

  private scope(p: Principal) {
    return { store_id: p.store_id, environment: p.environment, deleted_at: null };
  }

  /** https only, public host (static policy + DNS); 422 with the reason. */
  private async assertUrl(raw: string): Promise<string> {
    try {
      const url = assertWebhookUrl(raw);
      const normalized = url.toString();
      if (normalized.length > WEBHOOK_URL_MAX_LENGTH) {
        throw new WebhookUrlError(
          `Webhook URL exceeds ${WEBHOOK_URL_MAX_LENGTH} characters after normalization`,
        );
      }
      await resolveAndVet(url.hostname, this.resolver);
      return normalized;
    } catch (e) {
      const reason =
        e instanceof WebhookUrlError
          ? e.message
          : 'Webhook URL not allowed: host does not resolve';
      throw validationError({
        url: [`${reason}. La URL debe ser https y pública.`],
      });
    }
  }

  private async assertBelowLimit(p: Principal): Promise<void> {
    const active = await this.prisma.api_webhook_subscriptions.count({
      where: { ...this.scope(p), is_active: true },
    });
    if (active >= API_V1_WEBHOOK_MAX_ACTIVE) {
      throw new VendixHttpException(
        ErrorCodes.WEBHOOK_LIMIT_REACHED,
        `Máximo ${API_V1_WEBHOOK_MAX_ACTIVE} suscripciones activas por comercio y ambiente.`,
      );
    }
  }

  private async findOwn(p: Principal, id: number) {
    const row = await this.prisma.api_webhook_subscriptions.findFirst({
      where: { id, ...this.scope(p) },
      select: PUBLIC_SELECT,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.WEBHOOK_NOT_FOUND);
    return row;
  }

  async list(p: Principal): Promise<V1WebhookSubscription[]> {
    const rows = await this.prisma.api_webhook_subscriptions.findMany({
      where: this.scope(p),
      select: PUBLIC_SELECT,
      orderBy: { id: 'desc' },
    });
    return rows.map(toPublic);
  }

  async get(p: Principal, id: number): Promise<V1WebhookSubscription> {
    return toPublic(await this.findOwn(p, id));
  }

  /** Returns the signing secret exactly once. */
  async create(
    p: Principal,
    dto: V1CreateWebhookDto,
  ): Promise<V1WebhookSubscription & { secret: string }> {
    const url = await this.assertUrl(dto.url);
    await this.assertBelowLimit(p);
    const secret = generateV1WebhookSecret();
    const row = await this.prisma.api_webhook_subscriptions.create({
      data: {
        organization_id: p.organization_id,
        store_id: p.store_id,
        environment: p.environment,
        url,
        secret_enc: this.encryption.encrypt(secret),
        secret_hint: secret.slice(-4),
        event_types: dto.events,
        description: dto.description ?? null,
        created_by_api_key_id: p.api_key_id ?? null,
      },
      select: PUBLIC_SELECT,
    });
    return { ...toPublic(row), secret };
  }

  async update(
    p: Principal,
    id: number,
    dto: V1UpdateWebhookDto,
  ): Promise<V1WebhookSubscription> {
    const current = await this.findOwn(p, id);
    const data: Prisma.api_webhook_subscriptionsUpdateManyMutationInput = {};
    if (dto.url !== undefined) data.url = await this.assertUrl(dto.url);
    if (dto.events !== undefined) data.event_types = dto.events;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.is_active !== undefined) {
      if (dto.is_active && !current.is_active) await this.assertBelowLimit(p);
      data.is_active = dto.is_active;
    }
    if (Object.keys(data).length) {
      await this.prisma.api_webhook_subscriptions.updateMany({
        where: { id, ...this.scope(p) },
        data,
      });
    }
    return this.get(p, id);
  }

  /**
   * Soft delete: the subscription stops receiving events at once (pending
   * deliveries become `dead`) and keeps its history. 404 afterwards.
   */
  async remove(p: Principal, id: number): Promise<{ id: number; deleted: true }> {
    await this.findOwn(p, id);
    const now = new Date();
    await this.prisma.api_webhook_subscriptions.updateMany({
      where: { id, ...this.scope(p) },
      data: { is_active: false, deleted_at: now },
    });
    await this.prisma.api_webhook_deliveries.updateMany({
      where: {
        subscription_id: id,
        store_id: p.store_id,
        status: { in: ['pending', 'failed'] },
      },
      data: {
        status: 'dead',
        last_error: 'Suscripción eliminada',
        next_attempt_at: null,
      },
    });
    return { id, deleted: true };
  }

  /** Latest deliveries with their last attempts (no payload). */
  async deliveries(p: Principal, id: number, limit?: number) {
    await this.findOwn(p, id);
    const rows = await this.prisma.api_webhook_deliveries.findMany({
      where: { subscription_id: id, store_id: p.store_id },
      select: DELIVERY_SELECT,
      orderBy: { id: 'desc' },
      take: Math.min(limit ?? 20, API_V1_WEBHOOK_DELIVERIES_MAX),
    });
    return rows.map((r) => ({ ...r, id: String(r.id) }));
  }
}
