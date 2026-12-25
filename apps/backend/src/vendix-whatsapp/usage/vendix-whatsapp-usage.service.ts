import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { localCivil } from '../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { VendixWhatsappConfigService } from '../config/vendix-whatsapp-config.service';

/** Vendix paga: el mes es el de Bogotá para todas las tiendas. */
const BILLING_TIMEZONE = 'America/Bogota';

export interface VendixWhatsappUsageView {
  period_start: string;
  messages: number;
  monthly_limit: number;
  limit_reached: boolean;
}

/**
 * Consumo y tope mensual por tienda. `reserve` es una sola sentencia
 * condicional: dos envíos simultáneos no pueden usar los dos el último cupo.
 */
@Injectable()
export class VendixWhatsappUsageService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: VendixWhatsappConfigService,
  ) {}

  /** `YYYY-MM-01` del mes de `now`. */
  period(now = new Date()): string {
    const { year, month } = localCivil(now, BILLING_TIMEZONE);
    return `${year}-${String(month).padStart(2, '0')}-01`;
  }

  /** Aparta un mensaje. `false` = la tienda llegó al tope. */
  async reserve(store_id: number, period: string, cost: number): Promise<boolean> {
    const limit = await this.limitOf(store_id);
    if (limit <= 0) return false;
    const rows = await this.prisma.$queryRaw<{ messages: number }[]>(Prisma.sql`
      INSERT INTO "platform_whatsapp_usage" AS u ("store_id", "period_start", "messages", "cost")
      VALUES (${store_id}::int, ${period}::date, 1, ${cost}::numeric)
      ON CONFLICT ("store_id", "period_start") DO UPDATE
        SET "messages" = u."messages" + 1,
            "cost" = u."cost" + EXCLUDED."cost",
            "updated_at" = now()
        WHERE u."messages" < ${limit}::int
      RETURNING "messages"`);
    return rows.length > 0;
  }

  /** Devuelve un mensaje que con certeza no salió. */
  async release(store_id: number, period: string, cost: number): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE "platform_whatsapp_usage"
      SET "messages" = GREATEST("messages" - 1, 0),
          "cost" = GREATEST("cost" - ${cost}::numeric, 0),
          "updated_at" = now()
      WHERE "store_id" = ${store_id}::int AND "period_start" = ${period}::date`);
  }

  /** `true` una sola vez por tienda y mes: quien la recibe avisa del tope. */
  async claimLimitNotice(store_id: number, now = new Date()): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ store_id: number }[]>(Prisma.sql`
      INSERT INTO "platform_whatsapp_usage" AS u ("store_id", "period_start", "limit_notified_at")
      VALUES (${store_id}::int, ${this.period(now)}::date, now())
      ON CONFLICT ("store_id", "period_start") DO UPDATE
        SET "limit_notified_at" = now(), "updated_at" = now()
        WHERE u."limit_notified_at" IS NULL
      RETURNING "store_id"`);
    return rows.length > 0;
  }

  async view(store_id: number, now = new Date()): Promise<VendixWhatsappUsageView> {
    const period_start = this.period(now);
    const [monthly_limit, row] = await Promise.all([
      this.limitOf(store_id),
      this.prisma.platform_whatsapp_usage.findUnique({
        where: { store_id_period_start: { store_id, period_start: new Date(period_start) } },
        select: { messages: true },
      }),
    ]);
    const messages = row?.messages ?? 0;
    return { period_start, messages, monthly_limit, limit_reached: messages >= monthly_limit };
  }

  async limitOf(store_id: number): Promise<number> {
    const own = await this.prisma.platform_whatsapp_store_settings.findUnique({
      where: { store_id },
      select: { monthly_limit: true },
    });
    return own?.monthly_limit ?? (await this.config.runtime()).default_monthly_limit;
  }
}
