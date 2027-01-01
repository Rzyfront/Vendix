import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import type { Request } from 'express';
import { normalizeHostname, resolveTenantHostname } from '@common/utils/tenant-hostname.util';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { PublicDomainsService } from '../../public/domains/public-domains.service';

export interface LoyaltySite {
  store_id: number;
  organization_id: number;
  /** Quien entró con su cuenta en esta misma tienda. */
  customer_id: number | null;
}

type Tenant = { store_id?: number | null; organization_id?: number | null };
export type SiteRequest = Request & {
  domain_context?: Tenant;
  user?: { id: number; store_id?: number | null };
};

const CACHE_MS = 300_000;

/**
 * §7.2 — la tienda del sitio que la persona está viendo. `x-store-id` manda sobre
 * el dominio y cualquiera puede escribirlo: si el dominio es de otra tienda, no se
 * abre. La sesión de otra tienda no cuenta como sesión.
 */
@Injectable()
export class LoyaltySiteService {
  constructor(
    private readonly domains: PublicDomainsService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async resolve(req: SiteRequest): Promise<LoyaltySite> {
    const { store_id, organization_id } = req.domain_context ?? {};
    if (!store_id || !organization_id) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
    const hosts = new Set([originHost(req.headers.origin), resolveTenantHostname(req)]);
    for (const host of hosts) {
      const owner = host ? await this.storeOf(host) : null;
      if (owner && owner !== Number(store_id)) {
        throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
      }
    }
    const { user } = req;
    return {
      store_id: Number(store_id),
      organization_id: Number(organization_id),
      customer_id: user && Number(user.store_id) === Number(store_id) ? user.id : null,
    };
  }

  /** Comparte la caché de `DomainResolverMiddleware`. Un dominio sin tienda no dice nada. */
  private async storeOf(hostname: string): Promise<number | null> {
    const key = `domain:${hostname}`;
    const cached = await this.cache.get<Tenant>(key);
    if (cached) return cached.store_id ? Number(cached.store_id) : null;
    const domain = await this.domains.resolveDomain(hostname).catch(() => null);
    if (!domain) return null;
    await this.cache.set(
      key,
      { store_id: domain.store_id, organization_id: domain.organization_id },
      CACHE_MS,
    );
    return domain.store_id ?? null;
  }
}

function originHost(origin: string | undefined): string | null {
  if (!origin) return null;
  try {
    return normalizeHostname(new URL(origin).hostname) || null;
  } catch {
    return null;
  }
}
