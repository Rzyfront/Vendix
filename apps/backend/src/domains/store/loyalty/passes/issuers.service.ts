import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import type { CreateIssuerDto, UpdateIssuerDto } from '../dto/loyalty-issuer.dto';
import { LoyaltySecretsService } from '../loyalty-secrets.service';
import { colombiaDay, daysLeft, endOfColombiaDay } from './issuer-expiry';
import { IssuerHealthService, type StoredIssuer } from './issuer-health.service';
import { parseServiceAccount } from './issuer-key';
import { safeReason } from './pass-platform';

/** Lo único que sale de aquí. Ninguna columna cifrada entra en esta lista. */
const PUBLIC_ISSUER = {
  id: true,
  label: true,
  issuer_id: true,
  service_account_email: true,
  cert_expires_at: true,
  status: true,
  last_check_at: true,
  last_error: true,
  organization: { select: { id: true, name: true } },
} satisfies Prisma.loyalty_wallet_issuersSelect;

type PublicRow = Prisma.loyalty_wallet_issuersGetPayload<{ select: typeof PUBLIC_ISSUER }>;

const toPublic = ({ cert_expires_at, organization, ...row }: PublicRow) => ({
  ...row,
  expires_on: cert_expires_at && colombiaDay(cert_expires_at),
  days_left: cert_expires_at && daysLeft(cert_expires_at, new Date()),
  /** Vacío: el de Vendix, para las organizaciones que no tienen uno propio. */
  organization,
});
export type PublicIssuer = ReturnType<typeof toPublic>;

/** Emisores de Google Wallet que administra Vendix. La clave entra y no vuelve a salir. */
@Injectable()
export class IssuersService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly secrets: LoyaltySecretsService,
    private readonly health: IssuerHealthService,
    private readonly audit: AuditService,
  ) {}

  async list(): Promise<PublicIssuer[]> {
    const rows = await this.prisma.loyalty_wallet_issuers.findMany({
      where: { platform: 'google' },
      // Primero el de Vendix.
      orderBy: [{ organization_id: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      select: PUBLIC_ISSUER,
    });
    return rows.map(toPublic);
  }

  async create(dto: CreateIssuerDto, user_id: number | null): Promise<PublicIssuer> {
    const organization_id = dto.organization_id ?? null;
    if (organization_id !== null) {
      const organization = await this.prisma.organizations.findUnique({
        where: { id: organization_id },
        select: { id: true },
      });
      if (!organization) throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }
    const { private_key, ...account } = parseServiceAccount(dto.service_account_secret);
    const { id } = await this.prisma.loyalty_wallet_issuers.create({
      data: {
        platform: 'google',
        owner: organization_id === null ? 'platform' : 'organization',
        organization_id,
        label: dto.label,
        issuer_id: dto.issuer_id,
        ...account,
        key_enc: this.secrets.encrypt(private_key),
        cert_expires_at: dto.expires_on ? endOfColombiaDay(dto.expires_on) : null,
      },
      select: { id: true },
    });
    await this.log('LOYALTY_ISSUER_CREATED', id, user_id, {
      label: dto.label,
      organization_id,
      expires_on: dto.expires_on ?? null,
    });
    return this.get(id);
  }

  /**
   * Con archivo nuevo cambia la clave. En uno activo, la clave, el número de emisor y la
   * fecha solo se reemplazan por unos que sirvan.
   */
  async update(id: number, dto: UpdateIssuerDto, user_id: number | null): Promise<PublicIssuer> {
    const issuer = await this.require(id);
    const active = issuer.status === 'active';
    const issuer_id = dto.issuer_id ?? issuer.issuer_id ?? '';
    const moved = issuer_id !== (issuer.issuer_id ?? '');
    if (moved && (await this.prisma.loyalty_passes.count({ where: { issuer_id: id } }))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_HAS_PASSES);
    }
    const saved_day = issuer.cert_expires_at && colombiaDay(issuer.cert_expires_at);
    // Una fecha que ya estaba vencida no impide cambiar el nombre.
    if (active && dto.expires_on && (dto.service_account_secret || dto.expires_on !== saved_day)) {
      assertNotExpired(endOfColombiaDay(dto.expires_on));
    }
    const data: Prisma.loyalty_wallet_issuersUpdateManyMutationInput = {};
    if (dto.label) data.label = dto.label;
    if (dto.expires_on !== undefined) {
      data.cert_expires_at = dto.expires_on ? endOfColombiaDay(dto.expires_on) : null;
    }
    if (moved) {
      if (active && !dto.service_account_secret) {
        await this.probe(issuer.platform, () => this.health.credentials({ ...issuer, issuer_id }));
        Object.assign(data, { last_error: null, last_check_at: new Date() });
      }
      data.issuer_id = issuer_id;
      // Lo probado era el número anterior.
      if (issuer.status === 'testing') data.status = 'draft';
    }
    if (dto.service_account_secret) {
      const { private_key, ...account } = parseServiceAccount(dto.service_account_secret);
      if (active) {
        await this.probe(issuer.platform, () => ({ id, issuer_id, ...account, private_key }));
      }
      Object.assign(data, account, {
        key_enc: this.secrets.encrypt(private_key),
        // La fecha anterior era de la otra clave.
        cert_expires_at: dto.expires_on ? endOfColombiaDay(dto.expires_on) : null,
        status: active ? 'active' : 'draft',
        last_error: null,
        last_check_at: active ? new Date() : null,
      });
    }
    // Si otra persona lo cambió mientras se probaba la clave, no se pisa.
    const { count } = await this.prisma.loyalty_wallet_issuers.updateMany({
      where: {
        id,
        status: issuer.status,
        key_enc: issuer.key_enc,
        ...(moved && { issuer_id: issuer.issuer_id, passes: { none: {} } }),
      },
      data,
    });
    if (!count) throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_CHANGED);
    await this.log('LOYALTY_ISSUER_UPDATED', id, user_id, {
      label: dto.label,
      ...(moved && { issuer_id }),
      expires_on: dto.expires_on,
      key_replaced: !!dto.service_account_secret,
    });
    return this.get(id);
  }

  /** Dice hasta dónde se probó: solo la firma, o también la respuesta de Google. */
  async test(id: number) {
    const issuer = await this.require(id);
    const scope = await this.assertWorks(issuer);
    await this.prisma.loyalty_wallet_issuers.updateMany({
      where: { id, status: 'draft', key_enc: issuer.key_enc },
      data: { status: 'testing' },
    });
    return { scope, issuer: await this.get(id) };
  }

  async activate(id: number, user_id: number | null): Promise<PublicIssuer> {
    const issuer = await this.require(id);
    if (issuer.status === 'active') return this.get(id);
    await this.assertWorks(issuer);
    const { count } = await this.prisma.loyalty_wallet_issuers
      .updateMany({
        where: { id, status: { not: 'revoked' }, key_enc: issuer.key_enc },
        data: { status: 'active' },
      })
      .catch((error: unknown) => {
        // La base permite uno activo para Vendix y uno por organización.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_ACTIVE_EXISTS);
        }
        throw error;
      });
    if (!count) throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_CHANGED);
    await this.log('LOYALTY_ISSUER_ACTIVATED', id, user_id, { status: 'active' });
    return this.get(id);
  }

  async deactivate(id: number, user_id: number | null): Promise<PublicIssuer> {
    await this.require(id);
    const { count } = await this.prisma.loyalty_wallet_issuers.updateMany({
      where: { id, status: 'active' },
      data: { status: 'disabled' },
    });
    if (count) await this.log('LOYALTY_ISSUER_DEACTIVATED', id, user_id, { status: 'disabled' });
    return this.get(id);
  }

  private async assertWorks(issuer: StoredIssuer): Promise<'signature' | 'connection'> {
    if (issuer.status === 'revoked') {
      throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_REVOKED);
    }
    assertNotExpired(issuer.cert_expires_at);
    const result = await this.health.check(issuer);
    if (result.ok) return result.scope;
    // Ya no está «Probado».
    await this.prisma.loyalty_wallet_issuers.updateMany({
      where: { id: issuer.id, status: 'testing', key_enc: issuer.key_enc },
      data: { status: 'draft' },
    });
    if (result.revoked) throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_REVOKED);
    throw checkFailed(result.reason);
  }

  private async probe(...args: Parameters<IssuerHealthService['probe']>): Promise<void> {
    try {
      await this.health.probe(...args);
    } catch (error) {
      throw checkFailed(safeReason(error));
    }
  }

  private async require(id: number): Promise<StoredIssuer> {
    const issuer = await this.health.find(id);
    if (!issuer) throw new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_NOT_FOUND);
    return issuer;
  }

  private async get(id: number): Promise<PublicIssuer> {
    return toPublic(
      await this.prisma.loyalty_wallet_issuers.findUniqueOrThrow({
        where: { id },
        select: PUBLIC_ISSUER,
      }),
    );
  }

  private log(
    action: string,
    id: number,
    user_id: number | null,
    newValues: Record<string, unknown>,
  ): Promise<void> {
    return this.audit.log({
      userId: user_id ?? undefined,
      action,
      resource: AuditResource.SETTINGS,
      resourceId: id,
      newValues,
    });
  }
}

const checkFailed = (reason: string) =>
  new VendixHttpException(ErrorCodes.LOYALTY_ISSUER_CHECK_FAILED, undefined, { reason });

function assertNotExpired(expires_at: Date | null): void {
  if (expires_at && daysLeft(expires_at, new Date()) < 0) throw checkFailed('La clave ya venció');
}
