import type { ProductionSession } from '../interfaces/production-session.interface';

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

/** Headline of the session bar for each state. */
export function sessionHeadline(session: ProductionSession | null | undefined): string {
  if (!session || session.state === 'closed') return 'Sin sesión de producción';
  if (session.state === 'expired') {
    return `Sesión del ${sessionDateLabel(session.business_date)} sin cerrar`;
  }
  return 'Sesión de producción activa';
}
