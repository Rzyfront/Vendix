import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/**
 * Tablas de las que sale la copia. Cada una avisa sus cambios con el trigger
 * `catalog_copy_touch` (migración 20270429090000). Si la copia empieza a leer
 * otra tabla, agrégala aquí y en una migración nueva: la prueba contra Postgres
 * falla si se lee una tabla que no avisa.
 */
export const CATALOG_COPY_TABLES = [
  'products',
  'product_images',
  'product_variants',
  'product_categories',
  'product_tax_assignments',
  'product_price_tier_assignments',
  'product_price_tier_overrides',
  'price_tiers',
  'categories',
  'brands',
  'tax_categories',
  'tax_rates',
  'store_settings',
  'menus',
  'menu_sections',
  'menu_section_items',
  'menu_availability_windows',
  'lodging_unit_types',
  'promotions',
  'promotion_products',
  'promotion_categories',
  'promotion_quantity_tiers',
] as const;

/** Qué se guarda. Súbele el número a `FORMAT` si cambia lo que trae una copia. */
export type CatalogCopyKind = 'card' | 'card-variants' | 'detail' | 'menus';
const FORMAT = 'v1';

/** Vencimiento de seguridad, por si un cambio no avisara. */
const TTL_MS = 5 * 60 * 1000;
/** Más que esto y se consulta la base: Redis lento no debe frenar la tienda. */
const REDIS_WAIT_MS = 250;
/** Tras un fallo de Redis, no se le pregunta por un momento. */
const REDIS_PAUSE_MS = 10_000;
/** Cada cuánto se vuelve a mirar si los triggers existen, cuando faltan. */
const TRIGGERS_RETRY_MS = 5 * 60 * 1000;

/**
 * Copia lista del catálogo público, por tienda, que se reemplaza al editar.
 *
 * El número de versión sale de la base y cambia al confirmarse una edición, así
 * que la copia anterior deja de usarse en la siguiente consulta: no hay espera
 * ni un borrado que pueda perderse. La versión se lee ANTES que los datos; si
 * alguien edita mientras se arma la copia, queda con la versión vieja y nadie
 * vuelve a pedirla.
 *
 * Existencias, horarios y promociones no se guardan aquí: se calculan al
 * responder. Si algo falla, el catálogo consulta la base como siempre.
 */
@Injectable()
export class CatalogCopyService {
  private readonly logger = new Logger(CatalogCopyService.name);
  private readonly on: boolean;
  private triggersReady = false;
  private triggersCheckedAt = 0;
  private redisPausedUntil = 0;

  constructor(
    private readonly prisma: GlobalPrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    config: ConfigService,
  ) {
    this.on = config.get<string>('CATALOG_COPY')?.trim().toLowerCase() !== 'off';
  }

  /** Versión vigente de la tienda; `null` = responder sin copia. */
  async version(store_id: number | null | undefined): Promise<string | null> {
    if (!this.on || !store_id) return null;
    if (Date.now() < this.redisPausedUntil) return null;
    try {
      if (!(await this.hasTriggers())) return null;
      // Cuenta y máximo: una transacción larga puede confirmarse después de otra
      // más nueva, y solo con el máximo su cambio pasaría inadvertido.
      const [row] = await this.prisma.$queryRaw<{ version: string }[]>(Prisma.sql`
        SELECT count(*) || '-' || COALESCE(max(txid), 0) AS version
        FROM catalog_changes WHERE store_id = ${store_id}`);
      return row?.version ?? null;
    } catch (error) {
      this.logger.warn(`Catálogo sin copia: ${(error as Error)?.message}`);
      return null;
    }
  }

  /**
   * Devuelve las copias pedidas. `load` arma las que faltan con datos de la base
   * y debe lanzar si algo falló: un resultado a medias no se puede guardar.
   *
   * Con sesión iniciada la copia no se lee ni se guarda: todo sale de la base.
   */
  async many<T>(
    store_id: number,
    version: string,
    kind: CatalogCopyKind,
    ids: number[],
    load: (missing: number[]) => Promise<Map<number, T>>,
  ): Promise<Map<number, T>> {
    const found = new Map<number, T>();
    if (ids.length === 0) return found;
    const keyOf = (id: number) => `catalog:copy:${FORMAT}:${store_id}:${version}:${kind}:${id}`;

    const useCopy = !RequestContextService.hasSession();

    const saved = useCopy ? await this.askRedis(() => this.redis.mget(ids.map(keyOf))) : null;
    saved?.forEach((text, i) => {
      if (text) found.set(ids[i], JSON.parse(text) as T);
    });
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length === 0) return found;

    const texts = new Map<number, string>();
    for (const [id, value] of await load(missing)) {
      const text = JSON.stringify(value);
      texts.set(id, text);
      // Se devuelve lo mismo que se leerá después: la primera respuesta y las
      // siguientes son idénticas.
      found.set(id, JSON.parse(text) as T);
    }
    if (useCopy && texts.size > 0) {
      await this.askRedis(() => {
        const batch = this.redis.pipeline();
        texts.forEach((text, id) => batch.set(keyOf(id), text, 'PX', TTL_MS));
        return batch.exec();
      });
    }
    return found;
  }

  /** Limpia los avisos viejos. Como todo `@Cron`, no corre en el rol `api`. */
  @Cron('15 8 * * *', { timeZone: 'UTC' })
  async removeOldChanges(): Promise<void> {
    try {
      // Un día es mucho más que lo que vive una copia: quitar un aviso solo hace
      // que la siguiente visita la arme otra vez.
      await this.prisma.$executeRaw(
        Prisma.sql`DELETE FROM catalog_changes WHERE created_at < now() - interval '1 day'`,
      );
    } catch (error) {
      this.logger.error(`No se limpiaron los avisos del catálogo: ${(error as Error)?.message}`);
    }
  }

  /** Sin los triggers nadie avisaría de los cambios: no se usa la copia. */
  private async hasTriggers(): Promise<boolean> {
    if (this.triggersReady) return true;
    if (Date.now() - this.triggersCheckedAt < TRIGGERS_RETRY_MS) return false;
    const rows = await this.prisma.$queryRaw<{ name: string }[]>(Prisma.sql`
      SELECT c.relname::text AS name
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'catalog_copy_touch' AND t.tgenabled <> 'D'`);
    this.triggersCheckedAt = Date.now();
    const present = new Set(rows.map((row) => row.name));
    const absent = CATALOG_COPY_TABLES.filter((table) => !present.has(table));
    this.triggersReady = absent.length === 0;
    if (!this.triggersReady) {
      this.logger.warn(`Catálogo sin copia: faltan los avisos de ${absent.join(', ')}`);
    }
    return this.triggersReady;
  }

  private async askRedis<R>(ask: () => Promise<R>): Promise<R | null> {
    if (Date.now() < this.redisPausedUntil) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        ask(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Redis no respondió a tiempo')), REDIS_WAIT_MS);
        }),
      ]);
    } catch (error) {
      this.redisPausedUntil = Date.now() + REDIS_PAUSE_MS;
      this.logger.warn(`Copia del catálogo en pausa: ${(error as Error)?.message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
