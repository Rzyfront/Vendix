/**
 * Atribución del consumo de producción a la sesión del día de una planta.
 *
 * Regla (como las estaciones del KDS): cada producto se produce en su planta
 * (`products.production_plant_id`) o, sin ella, en la planta por defecto de la
 * tienda. El consumo se estampa con la sesión ABIERTA de hoy de esa planta:
 * - la del operador que actúa, si está abierta hoy en esa planta;
 * - si no, la primera que se abrió hoy en esa planta (`started_at` asc).
 * Sin sesión abierta de la planta el consumo NO se bloquea: queda pendiente con
 * `production_plant_id` + `production_business_date`, y la primera sesión que se
 * abra ese día en esa planta lo reclama (`claimPendingConsumption`).
 *
 * Funciones sobre un cliente Prisma (servicio con scope o transacción) en vez de
 * un servicio DI: las usan Producción, Planta y el gancho de pedidos programados
 * sin importar el módulo de sesiones.
 */

/** Campos de `inventory_transactions` que atribuyen un consumo de producción. */
export interface ProductionAttribution {
  production_session_id: number | null;
  /** Solo en consumo pendiente (sin sesión): planta que lo produjo. */
  production_plant_id: number | null;
  /** Solo en consumo pendiente (sin sesión): día de negocio. */
  production_business_date: Date | null;
}

/** Cliente mínimo: servicio con scope, cliente base o transacción. */
export interface AttributionReader {
  production_sessions: {
    findMany(args: {
      where: Record<string, unknown>;
      orderBy?: Record<string, 'asc' | 'desc'>;
      select: Record<string, true>;
    }): Promise<Array<Record<string, unknown>>>;
  };
}

export interface AttributionWriter {
  inventory_transactions: {
    updateMany(args: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }): Promise<{ count: number }>;
  };
}

/** `YYYY-MM-DD` → valor de una columna `@db.Date`. */
export function businessDateValue(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

/** Atribución a una sesión concreta (sin campos de pendiente). */
export function sessionAttribution(sessionId: number | null): ProductionAttribution {
  return {
    production_session_id: sessionId,
    production_plant_id: null,
    production_business_date: null,
  };
}

/**
 * Campos a pasar a `StockLevelManager.updateStock`: solo los que tienen valor,
 * así un movimiento sin atribución sale idéntico a como salía antes.
 */
export function attributionFields(
  attribution: ProductionAttribution | null | undefined,
): Partial<ProductionAttribution> {
  return Object.fromEntries(
    Object.entries(attribution ?? {}).filter(([, value]) => value != null),
  ) as Partial<ProductionAttribution>;
}

/**
 * Sesión abierta de hoy de la planta que produce, o consumo pendiente con la
 * planta y el día. `plantId` null = tienda sin plantas: cuentan las sesiones
 * sin planta.
 */
export async function resolvePlantAttribution(
  db: AttributionReader,
  p: { storeId: number; plantId: number | null; today: string; actorUserId?: number | null },
): Promise<ProductionAttribution> {
  const open = await db.production_sessions.findMany({
    where: {
      store_id: p.storeId,
      plant_id: p.plantId,
      status: 'open',
      business_date: businessDateValue(p.today),
    },
    orderBy: { started_at: 'asc' },
    select: { id: true, user_id: true },
  });
  const chosen =
    (p.actorUserId != null && open.find((s) => s.user_id === p.actorUserId)) || open[0];
  if (chosen) return sessionAttribution(chosen.id as number);
  return {
    production_session_id: null,
    production_plant_id: p.plantId,
    production_business_date: businessDateValue(p.today),
  };
}

/**
 * La sesión que se abre reclama el consumo pendiente de su planta y su día
 * (pedidos programados que consumieron sin sesión abierta de la planta),
 * siempre dentro de la tienda `storeId`.
 */
export async function claimPendingConsumption(
  db: AttributionWriter,
  p: { storeId: number; sessionId: number; plantId: number | null; businessDate: string },
): Promise<number> {
  const { count } = await db.inventory_transactions.updateMany({
    where: {
      // Filtro de tienda explícito: puede correr con el `tx` base (sin scope).
      products: { store_id: p.storeId },
      production_session_id: null,
      production_plant_id: p.plantId,
      production_business_date: businessDateValue(p.businessDate),
    },
    data: { production_session_id: p.sessionId },
  });
  return count;
}
