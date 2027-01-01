import { createHash } from 'crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PlatformIncidentService } from '@common/incidents';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { LoyaltySecretsService } from '../loyalty-secrets.service';
import { assertCanSign } from './issuer-key';
import {
  type IssuerCredentials,
  PASS_PLATFORMS,
  type PassPlatform,
  PassIssuerRevokedError,
  PassPlatformError,
  safeReason,
  type WalletPlatform,
} from './pass-platform';

const INCIDENT_SOURCE = 'loyalty_wallet';
const CHECK_TIMEOUT_MS = 15_000;
/** Más que los 30 días entre el primer aviso de vencimiento y el siguiente. */
const INCIDENT_DEDUPE_SECONDS = 90 * 24 * 60 * 60;

/** Con la clave cifrada: solo para firmar, nunca para responder. */
const STORED_ISSUER = {
  id: true,
  platform: true,
  label: true,
  status: true,
  issuer_id: true,
  service_account_email: true,
  key_id: true,
  key_enc: true,
  cert_expires_at: true,
} as const;

export interface StoredIssuer {
  id: number;
  platform: string;
  label: string;
  status: string;
  issuer_id: string | null;
  service_account_email: string | null;
  key_id: string | null;
  key_enc: string | null;
  cert_expires_at: Date | null;
}

export type IssuerCheck =
  /** `connection`: además respondió la billetera. */
  | { ok: true; scope: 'signature' | 'connection' }
  | { ok: false; reason: string; revoked: boolean };

/** Estado de los emisores: prueba su clave, los detiene si la billetera la quitó y avisa. */
@Injectable()
export class IssuerHealthService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly secrets: LoyaltySecretsService,
    private readonly incidents: PlatformIncidentService,
    private readonly platform_org: PlatformOrgService,
    @Inject(PASS_PLATFORMS) private readonly platforms: readonly PassPlatform[],
  ) {}

  /** Billetera conectada, o `undefined` si todavía no existe. */
  wallet(platform: string): PassPlatform | undefined {
    return this.platforms.find((item) => item.platform === platform);
  }

  connected(): WalletPlatform[] {
    return this.platforms.map((item) => item.platform);
  }

  find(
    id: number,
    db: Pick<Prisma.TransactionClient, 'loyalty_wallet_issuers'> = this.prisma,
  ): Promise<StoredIssuer | null> {
    return db.loyalty_wallet_issuers.findFirst({
      where: { id, platform: 'google' },
      select: STORED_ISSUER,
    });
  }

  withStatus(status: string): Promise<StoredIssuer[]> {
    return this.prisma.loyalty_wallet_issuers.findMany({
      where: { platform: 'google', status },
      orderBy: { id: 'asc' },
      select: STORED_ISSUER,
    });
  }

  credentials(issuer: StoredIssuer): IssuerCredentials {
    const { id, issuer_id, service_account_email, key_id, key_enc } = issuer;
    if (!issuer_id || !service_account_email || !key_id || !key_enc) {
      throw new PassPlatformError('Al emisor le faltan datos');
    }
    return {
      id,
      issuer_id,
      service_account_email,
      key_id,
      private_key: this.secrets.decrypt(key_enc),
    };
  }

  /** Prueba la clave y anota el resultado. */
  async check(issuer: StoredIssuer): Promise<IssuerCheck> {
    try {
      const scope = await this.probe(issuer.platform, () => this.credentials(issuer));
      await this.record(issuer, { last_error: null });
      return { ok: true, scope };
    } catch (error) {
      const reason = safeReason(error);
      if (error instanceof PassIssuerRevokedError) {
        await this.revoke(issuer, reason);
        return { ok: false, reason, revoked: true };
      }
      await this.record(issuer, { last_error: reason });
      return { ok: false, reason, revoked: false };
    }
  }

  /** Firma de prueba y, si la billetera está conectada, su respuesta. */
  async probe(
    platform: string,
    credentials: () => IssuerCredentials,
  ): Promise<'signature' | 'connection'> {
    const issuer = credentials();
    assertCanSign(issuer.private_key);
    const wallet = this.wallet(platform);
    if (!wallet) return 'signature';
    await wallet.check(issuer, AbortSignal.timeout(CHECK_TIMEOUT_MS));
    return 'connection';
  }

  /**
   * Detiene el emisor: su cola queda quieta y las tarjetas siguen por enlace. Si entre
   * tanto le cambiaron la clave, no se toca: la rechazada era la anterior.
   */
  async revoke(issuer: StoredIssuer, reason: string): Promise<void> {
    if (await this.record(issuer, { status: 'revoked', last_error: reason })) {
      await this.reportRevoked(issuer);
    }
  }

  async reportRevoked(issuer: StoredIssuer): Promise<void> {
    const key = createHash('sha256').update(issuer.key_enc ?? '').digest('hex').slice(0, 12);
    await this.report(issuer, {
      dedupeKey: `loyalty-issuer-revoked:${issuer.id}:${key}`,
      severity: 'critical',
      title: `Google Wallet rechazó la clave de «${issuer.label}»`,
      summary:
        'Las tarjetas de fidelidad guardadas en Google Wallet dejaron de actualizarse. ' +
        'Las ventas, los sellos y la tarjeta por enlace siguen igual. ' +
        'Sube una clave nueva en Sistema › Tarjeta de fidelidad y vuelve a activar el emisor.',
    });
  }

  /** Va a la organización de Vendix, no a la de la tienda. */
  async report(
    issuer: Pick<StoredIssuer, 'id' | 'label'>,
    incident: {
      dedupeKey: string;
      severity: 'warning' | 'critical';
      title: string;
      summary: string;
      reason?: string;
      /** Cuando la falla es de una sola tienda. */
      store?: string;
    },
  ): Promise<void> {
    const { reason, store, ...input } = incident;
    const organization = await this.platform_org.getPlatformOrganizationId().catch(() => null);
    await this.incidents.report({
      ...input,
      dedupeTtlSeconds: INCIDENT_DEDUPE_SECONDS,
      source: INCIDENT_SOURCE,
      details: { Emisor: issuer.label, 'Emisor (id)': issuer.id, Tienda: store, Motivo: reason },
      tags: ['loyalty'],
      organizationId: organization ?? 0,
    });
  }

  /** La falla pasó: se cierra su aviso, y si vuelve se avisa otra vez. */
  recovered(dedupeKey: string): Promise<void> {
    return this.incidents.recover({ source: INCIDENT_SOURCE, dedupeKey });
  }

  /** Solo si la clave sigue siendo la que se probó. */
  private async record(
    issuer: StoredIssuer,
    data: { status?: string; last_error: string | null },
  ): Promise<boolean> {
    const { count } = await this.prisma.loyalty_wallet_issuers.updateMany({
      where: {
        id: issuer.id,
        key_enc: issuer.key_enc,
        ...(data.status && { status: { not: data.status } }),
      },
      data: { ...data, last_check_at: new Date() },
    });
    return count > 0;
  }
}
