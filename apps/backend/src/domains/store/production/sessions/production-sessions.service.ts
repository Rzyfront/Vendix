import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  localDateString,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import {
  CloseProductionSessionDto,
  StartProductionSessionDto,
} from './production-session.dto';
import {
  assertPlantAccess,
  canAccessPlant,
  isPrivilegedCaller,
  plantAccessWhere,
  type PlantAccess,
  type PlantAccessReader,
  resolvePlantAccess,
} from '../../manufacturing/plants/plant-access.util';
import { findDefaultPlantId } from '../../manufacturing/plants/plant-resolution.util';
import type { ProductionSite } from '../production-site.util';
import {
  ProductionAttribution,
  claimPendingConsumption,
  resolvePlantAttribution,
  sessionAttribution,
} from './production-attribution.util';


/**
 * `active`  = abierta y del día de negocio de hoy: autoriza producir.
 * `expired` = abierta pero de un día anterior (quedó sin cerrar): se muestra
 *             vencida, no autoriza producir y se cierra con un clic.
 * `closed`  = cerrada; su `summary` es el snapshot inmutable.
 */
export type ProductionSessionState = 'active' | 'expired' | 'closed';

export interface ProductionSessionSupply {
  product_id: number;
  variant_id: number | null;
  name: string;
  variant_name: string | null;
  sku: string | null;
  unit: string | null;
  /** Cantidad neta consumida (positiva), en la unidad de stock del insumo. */
  quantity: number;
}

export interface ProductionSessionConsumption {
  movement_count: number;
  distinct_supplies: number;
  supplies: ProductionSessionSupply[];
  /** Órdenes iniciadas (o terminadas desde borrador) con esta sesión. */
  orders_started: number;
}

const SESSION_INCLUDE = {
  user: { select: { id: true, first_name: true, last_name: true } },
  plant: { select: { id: true, name: true } },
} satisfies Prisma.production_sessionsInclude;

type SessionRow = Prisma.production_sessionsGetPayload<{ include: typeof SESSION_INCLUDE }>;

/** Día de negocio de una columna `@db.Date` como `YYYY-MM-DD`. */
export function businessDateString(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** Estado derivado de una sesión frente al día de negocio de hoy. */
export function sessionState(
  session: { status: string; business_date: Date },
  today: string,
): ProductionSessionState {
  if (session.status === 'closed') return 'closed';
  return businessDateString(session.business_date) === today ? 'active' : 'expired';
}

/**
 * Sesión de producción del día — la jornada de UN usuario produciendo en UNA
 * tienda (Producción de cocina o Planta). Espejo de `KdsSessionsService`, atada
 * al operador y al día de negocio de la tienda en vez de a una estación.
 *
 * El tiempo transcurrido se calcula siempre desde `started_at` del servidor, y
 * los insumos consumidos son las filas de `inventory_transactions` estampadas
 * con `production_session_id`: no hay contador en el cliente que se pierda al
 * cambiar de módulo.
 */
@Injectable()
export class ProductionSessionsService {
  constructor(private readonly prisma: StorePrismaService) {}

  private requireContext(): { storeId: number; userId: number } {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!ctx.user_id) {
      // La sesión necesita un operador responsable: es todo su propósito.
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }
    return { storeId: ctx.store_id, userId: ctx.user_id };
  }

  /** Dueño/administrador: puede cerrar la sesión de otro usuario (espejo del KDS). */
  private isCallerPrivileged(): boolean {
    return isPrivilegedCaller(RequestContextService.getContext());
  }

  /** Día de negocio de hoy en la zona horaria de la tienda (`YYYY-MM-DD`). */
  async today(storeId: number): Promise<string> {
    const timezone = await resolveStoreTimezone(this.prisma, storeId);
    return localDateString(new Date(), timezone);
  }

  private findOpenForUser(storeId: number, userId: number) {
    return this.prisma.production_sessions.findFirst({
      where: { store_id: storeId, user_id: userId, status: 'open' },
      orderBy: { started_at: 'desc' },
      include: SESSION_INCLUDE,
    });
  }

  /** Cast: checking the scoped delegate against the minimal shape is very slow for tsc. */
  private plantAccess(): Promise<PlantAccess> {
    return resolvePlantAccess(this.prisma as unknown as PlantAccessReader);
  }

  /**
   * Plantas activas (de las que el usuario tiene acceso) para elegir al iniciar
   * la sesión, con la planta por defecto marcada (la `is_default`, o la activa
   * de menor id). QUI-1013 fase 2: con dos o más, `requires_plant_choice` —
   * el operario elige; nunca se inicia en silencio en la por defecto.
   */
  private async plantChoices(storeId: number, access?: PlantAccess) {
    const plantAccess = access ?? (await this.plantAccess());
    const plants = await this.prisma.manufacturing_plants.findMany({
      where: { store_id: storeId, is_active: true, ...plantAccessWhere(plantAccess, 'id') },
      orderBy: { id: 'asc' },
      select: { id: true, name: true, code: true, is_default: true },
    });
    const defaultId = plants.find((p) => p.is_default)?.id ?? plants[0]?.id ?? null;
    return {
      default_plant_id: defaultId,
      requires_plant_choice: plants.length > 1,
      plants: plants.map((p) => ({
        id: p.id,
        name: p.name,
        code: p.code,
        is_default: p.id === defaultId,
      })),
    };
  }

  /**
   * Planta de la sesión:
   * - pedida → activa, de la tienda y de las plantas del usuario;
   * - sin pedir, desde Producción de cocina (`site` ≠ `plant`, u omitido) → la
   *   planta por defecto de la tienda, como antes de QUI-1013 fase 2;
   * Solo en Planta (`site: 'plant'`):
   * - sin pedir y una sola planta activa (accesible) → esa (sin pasos extra);
   * - sin pedir y ninguna → `null` (cocina, como siempre); un usuario asignado
   *   a plantas sin ninguna activa → `MFG_PLANT_ACCESS_DENIED`;
   * - sin pedir y varias → `MFG_PLANT_REQUIRED`: hay que elegirla.
   */
  private async resolveSessionPlant(
    storeId: number,
    plantId?: number,
    site?: ProductionSite,
  ): Promise<number | null> {
    if (plantId == null && site !== 'plant') {
      // Producción de cocina: sin elegir, la planta por defecto (comportamiento
      // anterior). La cocina no pide planta aunque la tienda tenga varias.
      return findDefaultPlantId(this.prisma, storeId);
    }
    const access = await this.plantAccess();
    if (plantId == null) {
      const { plants } = await this.plantChoices(storeId, access);
      if (plants.length === 1) return plants[0].id;
      if (plants.length > 1) throw new VendixHttpException(ErrorCodes.MFG_PLANT_REQUIRED);
      if (access.restricted) throw new VendixHttpException(ErrorCodes.MFG_PLANT_ACCESS_DENIED);
      return null;
    }
    const plant = await this.prisma.manufacturing_plants.findFirst({
      where: { id: plantId, store_id: storeId },
      select: { id: true, is_active: true },
    });
    if (!plant) throw new VendixHttpException(ErrorCodes.MFG_PLANT_NOT_FOUND);
    if (!plant.is_active) throw new VendixHttpException(ErrorCodes.MFG_PLANT_INACTIVE);
    assertPlantAccess(access, plant.id);
    return plant.id;
  }

  /**
   * Sesión abierta del usuario actual (activa o vencida) con su consumo en
   * vivo, o `session: null`. `server_now` permite al cliente sincronizar su
   * reloj y calcular el transcurrido desde `started_at` sin deriva.
   */
  async getCurrent() {
    const { storeId, userId } = this.requireContext();
    const today = await this.today(storeId);
    const [open, choices] = await Promise.all([
      this.findOpenForUser(storeId, userId),
      this.plantChoices(storeId),
    ]);
    return {
      today,
      server_now: new Date().toISOString(),
      session: open ? await this.toView(open, today) : null,
      ...choices,
    };
  }

  /**
   * Inicia la sesión del día. Idempotente: con una sesión activa de hoy la
   * devuelve tal cual (doble clic, dos pestañas). Con una sesión VENCIDA (de un
   * día anterior) la cierra primero —marcada `closed_as_expired`— y abre la de
   * hoy: es el clic «Cerrar y empezar la de hoy».
   *
   * La sesión queda ligada a una planta: la elegida; sin elegir, la única
   * planta activa del usuario (NULL si no hay plantas). Con varias, elegirla es
   * obligatorio (QUI-1013 fase 2, ver `resolveSessionPlant`). Al abrirse reclama el
   * consumo de pedidos programados que su planta registró hoy sin sesión.
   */
  async start(dto: StartProductionSessionDto = {}) {
    const { storeId, userId } = this.requireContext();
    const today = await this.today(storeId);
    const open = await this.findOpenForUser(storeId, userId);
    if (open && sessionState(open, today) === 'active') return this.toView(open, today);
    const plantId = await this.resolveSessionPlant(storeId, dto.plant_id, dto.site);
    if (open) await this.closeRow(open, userId, today, { closing_notes: null });

    const now = new Date();
    try {
      // Crear la sesión y reclamar el consumo pendiente es atómico: si el
      // reclamo falla no queda una sesión abierta que, por idempotencia, jamás
      // volvería a reclamarlo. El `tx` es el cliente base (sin scope): la
      // tienda va explícita en ambos writes.
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const created = await tx.production_sessions.create({
          data: {
            store_id: storeId,
            user_id: userId,
            plant_id: plantId,
            business_date: new Date(`${today}T00:00:00.000Z`),
            status: 'open',
            started_at: now,
            updated_at: now,
          },
          select: { id: true },
        });
        await claimPendingConsumption(tx, {
          storeId,
          sessionId: created.id,
          plantId,
          businessDate: today,
        });
      });
    } catch (error) {
      // Índice único parcial `production_sessions_one_open_per_user`: otra
      // petición concurrente ganó. Se devuelve la sesión que quedó abierta.
      if ((error as { code?: string })?.code !== 'P2002') throw error;
    }
    const created = await this.findOpenForUser(storeId, userId);
    if (!created) throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_NOT_FOUND);
    return this.toView(created, today);
  }

  /** Cierra la sesión («Finalizar día») y congela su resumen en `summary`. */
  async close(sessionId: number, dto: CloseProductionSessionDto) {
    const { storeId, userId } = this.requireContext();
    const session = await this.prisma.production_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      include: SESSION_INCLUDE,
    });
    if (!session) throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_NOT_FOUND);
    if (session.status === 'closed') {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_ALREADY_CLOSED);
    }
    if (session.user_id !== userId && !this.isCallerPrivileged()) {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_NOT_OWNER);
    }
    const today = await this.today(storeId);
    await this.closeRow(session, userId, today, {
      closing_notes: dto.closing_notes ?? null,
    });
    return this.findOne(sessionId);
  }

  /**
   * QUI-1013 fase 2: la sesión de OTRO usuario en una planta que no es del
   * usuario actual → 403. La propia siempre se ve; las de cocina (sin planta),
   * como siempre.
   */
  private async assertSessionAccess(session: { user_id: number; plant_id: number | null }) {
    const userId = RequestContextService.getContext()?.user_id;
    if (session.plant_id == null || session.user_id === userId) return;
    const access = await this.plantAccess();
    if (!canAccessPlant(access, session.plant_id)) {
      throw new VendixHttpException(ErrorCodes.MFG_PLANT_ACCESS_DENIED);
    }
  }

  /** Detalle de una sesión de la tienda con su consumo (vivo o congelado). */
  async findOne(sessionId: number) {
    const { storeId } = this.requireContext();
    const session = await this.prisma.production_sessions.findFirst({
      where: { id: sessionId, store_id: storeId },
      include: SESSION_INCLUDE,
    });
    if (!session) throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_NOT_FOUND);
    await this.assertSessionAccess(session);
    return this.toView(session, await this.today(storeId));
  }

  /**
   * Regla de la jornada (como el KDS): sin sesión ACTIVA de hoy no se inicia
   * ni se produce. Devuelve el id de la sesión para estampar la orden.
   * - Sin sesión abierta → PRODUCTION_SESSION_REQUIRED.
   * - Con una sesión abierta de un día anterior → PRODUCTION_SESSION_EXPIRED
   *   (hay que cerrarla y abrir la de hoy; no se atribuye consumo de hoy a
   *   la jornada de ayer).
   */
  async assertCanProduce(): Promise<number> {
    const { storeId, userId } = this.requireContext();
    const open = await this.findOpenForUser(storeId, userId);
    if (!open) throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_REQUIRED);
    if (sessionState(open, await this.today(storeId)) !== 'active') {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_EXPIRED, undefined, {
        business_date: open.business_date,
      });
    }
    return open.id;
  }

  /**
   * A qué sesión va el consumo de una orden de la planta `plantId` que completa
   * el operador con la sesión `actorSessionId` (ya validada por
   * `assertCanProduce`): la del operador si es de esa planta (o si la orden o la
   * sesión no tienen planta); si no, la sesión abierta de hoy de esa planta; y
   * sin ella, consumo pendiente con planta + día (ver
   * `production-attribution.util`).
   */
  async attributeToPlant(
    actorSessionId: number,
    plantId: number | null,
  ): Promise<ProductionAttribution> {
    if (plantId == null) return sessionAttribution(actorSessionId);
    const { storeId, userId } = this.requireContext();
    const actor = await this.prisma.production_sessions.findFirst({
      where: { id: actorSessionId, store_id: storeId },
      select: { plant_id: true },
    });
    if (!actor || actor.plant_id == null || actor.plant_id === plantId) {
      return sessionAttribution(actorSessionId);
    }
    return resolvePlantAttribution(this.prisma, {
      storeId,
      plantId,
      today: await this.today(storeId),
      actorUserId: userId,
    });
  }

  /**
   * Insumos consumidos por la sesión: suma neta de `inventory_transactions`
   * estampadas con `production_session_id`, agrupada por insumo (y variante).
   * Solo cantidades, como el resumen del KDS: el costo vive en contabilidad.
   */
  async buildConsumption(sessionId: number): Promise<ProductionSessionConsumption> {
    const [rows, ordersStarted] = await Promise.all([
      this.prisma.inventory_transactions.findMany({
        where: { production_session_id: sessionId },
        select: {
          quantity_change: true,
          product_id: true,
          product_variant_id: true,
          products: { select: { name: true, sku: true, stock_unit: true } },
          product_variants: { select: { name: true } },
        },
      }),
      this.prisma.production_orders.count({ where: { production_session_id: sessionId } }),
    ]);

    const bySupply = new Map<string, ProductionSessionSupply>();
    for (const row of rows) {
      const variantId = row.product_variant_id ?? null;
      const key = `${row.product_id}:${variantId ?? ''}`;
      const acc = bySupply.get(key) ?? {
        product_id: row.product_id,
        variant_id: variantId,
        name: row.products?.name ?? `#${row.product_id}`,
        variant_name: row.product_variants?.name ?? null,
        sku: row.products?.sku ?? null,
        unit: row.products?.stock_unit ?? null,
        quantity: 0,
      };
      // El consumo se registra NEGATIVO; la vista es "cuánto se consumió".
      acc.quantity -= row.quantity_change;
      bySupply.set(key, acc);
    }
    const supplies = [...bySupply.values()]
      .filter((s) => s.quantity !== 0)
      .sort((a, b) => a.name.localeCompare(b.name, 'es'));

    return {
      movement_count: rows.length,
      distinct_supplies: supplies.length,
      supplies,
      orders_started: ordersStarted,
    };
  }

  private async closeRow(
    session: SessionRow,
    userId: number,
    today: string,
    opts: { closing_notes: string | null },
  ) {
    const consumption = await this.buildConsumption(session.id);
    const now = new Date();
    const closedAsExpired = sessionState(session, today) === 'expired';
    const { count } = await this.prisma.production_sessions.updateMany({
      where: { id: session.id, store_id: session.store_id, status: 'open' },
      data: {
        status: 'closed',
        ended_at: now,
        closed_by: userId,
        closing_notes: opts.closing_notes,
        summary: {
          ...consumption,
          duration_seconds: Math.max(
            0,
            Math.round((now.getTime() - session.started_at.getTime()) / 1000),
          ),
          closed_as_expired: closedAsExpired,
        } as unknown as Prisma.InputJsonValue,
        updated_at: now,
      },
    });
    if (count !== 1) {
      throw new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_ALREADY_CLOSED);
    }
  }

  private async toView(session: SessionRow, today: string) {
    const state = sessionState(session, today);
    const consumption =
      state === 'closed' && session.summary
        ? (session.summary as unknown as ProductionSessionConsumption)
        : await this.buildConsumption(session.id);
    return {
      id: session.id,
      store_id: session.store_id,
      user_id: session.user_id,
      user: session.user ?? null,
      plant_id: session.plant_id ?? null,
      plant: session.plant ?? null,
      business_date: businessDateString(session.business_date),
      status: session.status,
      state,
      started_at: session.started_at,
      ended_at: session.ended_at,
      closing_notes: session.closing_notes,
      consumption,
    };
  }
}
