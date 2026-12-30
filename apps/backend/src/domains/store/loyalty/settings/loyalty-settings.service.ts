import { Injectable } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@prisma/client';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { LOYALTY_PLATFORM_SETTINGS_KEY } from '../loyalty.constants';
import {
  type LoyaltyPlatform,
  parseLoyaltyPlatform,
  readLoyaltyPlatform,
} from './loyalty-platform';

export interface LoyaltySwitches {
  /** Interruptor general de Vendix; nace apagado. */
  platform_enabled: boolean;
  /** Vendix la ofrece a esta tienda: a todas, o por estar en la lista. */
  allowed: boolean;
  /** La enciende la tienda; nace apagada. */
  enabled: boolean;
  /** La apaga Vendix solo para esta tienda. */
  blocked: boolean;
}

/** La tienda puede verla y configurarla. */
export const isLoyaltyAvailable = (s: LoyaltySwitches): boolean =>
  s.platform_enabled && s.allowed && !s.blocked;

/** Además la tienda la encendió: da sellos y se ofrece a los clientes. */
export const isLoyaltyOpen = (s: LoyaltySwitches): boolean =>
  isLoyaltyAvailable(s) && s.enabled;

const allows = (platform: LoyaltyPlatform, store_id: number): boolean =>
  platform.all_stores || platform.stores.includes(store_id);

/** Los interruptores de una tienda, también dentro de una transacción. */
export async function readLoyaltySwitches(
  db: Pick<PrismaClient, 'platform_settings' | 'store_loyalty_settings'>,
  store_id: number,
): Promise<LoyaltySwitches> {
  const [platform, row] = await Promise.all([
    readLoyaltyPlatform(db),
    db.store_loyalty_settings.findUnique({
      where: { store_id },
      select: { enabled: true, blocked: true },
    }),
  ]);
  return {
    platform_enabled: platform.enabled,
    allowed: allows(platform, store_id),
    enabled: row?.enabled ?? false,
    blocked: row?.blocked ?? false,
  };
}

/** Los interruptores. Se leen de la base cada vez, sin caché. */
@Injectable()
export class LoyaltySettingsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly audit: AuditService,
  ) {}

  platform(): Promise<LoyaltyPlatform> {
    return readLoyaltyPlatform(this.prisma);
  }

  switches(store_id: number): Promise<LoyaltySwitches> {
    return readLoyaltySwitches(this.prisma, store_id);
  }

  /** Las tiendas que hoy dan sellos: la misma regla que `isLoyaltyOpen`. */
  async openStores(): Promise<number[]> {
    const platform = await this.platform();
    if (!platform.enabled) return [];
    const rows = await this.prisma.store_loyalty_settings.findMany({
      where: {
        enabled: true,
        blocked: false,
        ...(platform.all_stores ? {} : { store_id: { in: platform.stores } }),
      },
      select: { store_id: true },
    });
    return rows.map((row) => row.store_id);
  }

  /** Sin búsqueda, solo las de la lista y las que la encendieron o están bloqueadas. */
  async listStores(page: number, limit: number, search = '') {
    const platform = await this.platform();
    const name = search.trim();
    const where: Prisma.storesWhereInput = name
      ? { name: { contains: name, mode: 'insensitive' } }
      : {
          OR: [
            { id: { in: platform.stores } },
            {
              store_loyalty_settings: {
                is: { OR: [{ enabled: true }, { blocked: true }] },
              },
            },
          ],
        };
    const [total, rows] = await Promise.all([
      this.prisma.stores.count({ where }),
      this.prisma.stores.findMany({
        where,
        orderBy: { id: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          name: true,
          organizations: { select: { name: true } },
          store_loyalty_settings: { select: { enabled: true, blocked: true } },
        },
      }),
    ]);
    return {
      total,
      data: rows.map((row) => ({
        store_id: row.id,
        name: row.name,
        /** Dos organizaciones pueden tener tiendas con el mismo nombre. */
        organization_name: row.organizations.name,
        enabled: row.store_loyalty_settings?.enabled ?? false,
        allowed:
          allows(platform, row.id) && !row.store_loyalty_settings?.blocked,
      })),
    };
  }

  /** El interruptor de la tienda. */
  async setEnabled(
    owner: { store_id: number; organization_id: number; user_id: number },
    enabled: boolean,
  ): Promise<LoyaltySwitches> {
    const before = await this.switches(owner.store_id);
    if (enabled && !isLoyaltyAvailable(before)) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
    await this.prisma.store_loyalty_settings.upsert({
      where: { store_id: owner.store_id },
      create: {
        store_id: owner.store_id,
        enabled,
        updated_by: owner.user_id,
      },
      update: { enabled, updated_by: owner.user_id },
    });
    await this.audit.log({
      userId: owner.user_id,
      storeId: owner.store_id,
      organizationId: owner.organization_id,
      action: 'LOYALTY_SETTINGS_UPDATED',
      resource: AuditResource.SETTINGS,
      resourceId: owner.store_id,
      oldValues: { enabled: before.enabled },
      newValues: { enabled },
    });
    return { ...before, enabled };
  }

  /** Permitirla en una tienda la pone en la lista; quitarla también la bloquea. */
  async setAllowed(
    store_id: number,
    allowed: boolean,
    user_id: number | null,
  ): Promise<{ store_id: number; allowed: boolean }> {
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { id: true },
    });
    if (!store) {
      throw new VendixHttpException(
        ErrorCodes.STORE_FIND_001,
        'Esa tienda no existe.',
      );
    }
    await this.changePlatform(user_id, async (platform, tx) => {
      await tx.store_loyalty_settings.upsert({
        where: { store_id },
        create: { store_id, blocked: !allowed, updated_by: user_id },
        update: { blocked: !allowed, updated_by: user_id },
      });
      const others = platform.stores.filter((id) => id !== store_id);
      return { stores: allowed ? [...others, store_id] : others };
    });
    await this.audit.log({
      userId: user_id ?? undefined,
      storeId: store_id,
      action: 'LOYALTY_STORE_ALLOWED_UPDATED',
      resource: AuditResource.SETTINGS,
      resourceId: store_id,
      newValues: { allowed },
    });
    return { store_id, allowed };
  }

  async updatePlatform(
    patch: Partial<Omit<LoyaltyPlatform, 'stores'>>,
    user_id: number | null,
  ): Promise<LoyaltyPlatform> {
    const { before, after } = await this.changePlatform(
      user_id,
      async () => patch,
    );
    await this.audit.log({
      userId: user_id ?? undefined,
      action: 'LOYALTY_PLATFORM_UPDATED',
      resource: AuditResource.SETTINGS,
      oldValues: { ...before },
      newValues: { ...after },
    });
    return after;
  }

  /**
   * Los interruptores comparten una fila JSON: con turno, dos personas a la vez
   * no se pisan los cambios.
   */
  private changePlatform(
    user_id: number | null,
    change: (
      platform: LoyaltyPlatform,
      tx: Prisma.TransactionClient,
    ) => Promise<Partial<LoyaltyPlatform>>,
  ): Promise<{ before: LoyaltyPlatform; after: LoyaltyPlatform }> {
    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`platform_settings:${LOYALTY_PLATFORM_SETTINGS_KEY}`}))`;
      const row = await tx.platform_settings.findUnique({
        where: { key: LOYALTY_PLATFORM_SETTINGS_KEY },
        select: { value: true },
      });
      const before = parseLoyaltyPlatform(row?.value);
      const after = { ...before, ...(await change(before, tx)) };
      const value = { ...after, updated_by_user_id: user_id };
      await tx.platform_settings.upsert({
        where: { key: LOYALTY_PLATFORM_SETTINGS_KEY },
        create: {
          key: LOYALTY_PLATFORM_SETTINGS_KEY,
          value,
          description: 'Interruptores de la tarjeta de fidelidad',
        },
        update: { value, updated_at: new Date() },
      });
      return { before, after };
    });
  }
}
