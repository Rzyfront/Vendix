import type {
  ProductionSession,
  ProductionSessionPlant,
} from '../interfaces/production-session.interface';

/**
 * Pure helpers of the production session of the day. No Angular here, so the
 * bar and the gate only feed them the server data and the shared clock.
 */

/** Only an active session (open, from today) allows producing. */
export function canProduceWith(session: ProductionSession | null | undefined): boolean {
  return session?.state === 'active';
}

/**
 * Seconds since the session started, counted from the SERVER `started_at`
 * against the corrected clock, so a reload or another device shows the same
 * value. 0 when the start time cannot be read.
 */
export function sessionElapsedSeconds(startedAt: string | null | undefined, nowMs: number): number {
  if (!startedAt) return 0;
  const startMs = new Date(startedAt).getTime();
  if (!Number.isFinite(startMs)) return 0;
  return Math.max(0, Math.floor((nowMs - startMs) / 1000));
}

/** «3 insumos consumidos» / «1 insumo consumido» / «Sin insumos consumidos aún». */
export function sessionSuppliesLabel(count: number): string {
  if (count <= 0) return 'Sin insumos consumidos aún';
  return count === 1 ? '1 insumo consumido' : `${count} insumos consumidos`;
}

/** `YYYY-MM-DD` → `29/11/2026`, for the expired-session notice. */
export function sessionDateLabel(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ymd;
}

/** Rule of the day (backend catalog): why the server refused to start or produce. */
export type SessionGateKind = 'required' | 'expired';

export function sessionGateKind(errorCode: string | null | undefined): SessionGateKind | null {
  if (errorCode === 'PRODUCTION_SESSION_REQUIRED') return 'required';
  if (errorCode === 'PRODUCTION_SESSION_EXPIRED') return 'expired';
  return null;
}

/**
 * Dialog offered when the server refuses to start or produce without an
 * active session. The fresh session (if any) names the open day.
 */
export function sessionGatePrompt(
  kind: SessionGateKind,
  session: ProductionSession | null | undefined,
): { title: string; message: string } {
  if (kind === 'expired' || session?.state === 'expired') {
    const day =
      session?.state === 'expired'
        ? `del ${sessionDateLabel(session.business_date)}`
        : 'de un día anterior';
    return {
      title: 'Sesión de un día anterior sin cerrar',
      message: `Tu sesión ${day} sigue abierta. Al iniciar la de hoy se cierra la anterior y puedes seguir produciendo.`,
    };
  }
  return {
    title: 'Sin sesión de producción',
    message:
      'Para iniciar o producir órdenes necesitas tu sesión de producción del día. Al iniciarla empieza a contar tu jornada y los insumos que consumas quedan registrados en ella.',
  };
}

/**
 * Screen that starts the session: `kitchen` = Producción (restaurant),
 * `plant` = Planta (manufacturing). Only Planta makes the operator choose.
 */
export type ProductionSessionSite = 'kitchen' | 'plant';

/**
 * Plant to start the session in: the operator's pick while it is still one of
 * their active plants; with a single plant, that one (no extra step). With
 * several and no pick:
 * - Planta (QUI-1013 fase 2): `null` — the operator must choose, the session
 *   never starts silently in the default plant;
 * - Producción de cocina: the store's default plant, as before.
 * `null` without plants.
 */
export function sessionStartPlantId(
  plants: ProductionSessionPlant[],
  picked: number | null,
  site: ProductionSessionSite = 'plant',
  defaultPlantId: number | null = null,
): number | null {
  if (picked != null && plants.some((p) => p.id === picked)) return picked;
  if (plants.length === 1) return plants[0].id;
  if (site === 'plant') return null;
  if (defaultPlantId != null && plants.some((p) => p.id === defaultPlantId)) return defaultPlantId;
  return plants[0]?.id ?? null;
}

/** Planta with 2+ plants: the operator must pick one before starting. */
export function sessionNeedsPlantPick(
  plants: ProductionSessionPlant[],
  startPlantId: number | null,
  site: ProductionSessionSite = 'plant',
): boolean {
  return site === 'plant' && plants.length > 1 && startPlantId == null;
}

/** Message shown when starting without choosing the plant. */
export const SESSION_PLANT_REQUIRED_MESSAGE = 'Elige la planta en la que vas a producir';

/** «Planta Cocina · » prefix of the active bar line; empty without plant. */
export function sessionPlantPrefix(session: ProductionSession | null | undefined): string {
  return session?.plant?.name ? `Planta ${session.plant.name} · ` : '';
}

/** Headline of the session bar for each state. */
export function sessionHeadline(session: ProductionSession | null | undefined): string {
  if (!session || session.state === 'closed') return 'Sin sesión de producción';
  if (session.state === 'expired') {
    return `Sesión del ${sessionDateLabel(session.business_date)} sin cerrar`;
  }
  return 'Sesión de producción activa';
}
