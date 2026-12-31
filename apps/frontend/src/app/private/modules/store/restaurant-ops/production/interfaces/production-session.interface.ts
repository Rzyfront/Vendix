/**
 * Production session of the day (`/store/production-sessions`): the work day of
 * one operator producing in one store, shared by Producción and Planta.
 * Mirrors `ProductionSessionsService.toView` in the backend.
 */

/**
 * `active`  = open and from today's business day: allows producing.
 * `expired` = still open from an earlier day: shown as expired, does not allow
 *             producing, closed with one click.
 * `closed`  = closed; its consumption is the frozen summary.
 */
export type ProductionSessionState = 'active' | 'expired' | 'closed';

export interface ProductionSessionSupply {
  product_id: number;
  variant_id: number | null;
  name: string;
  variant_name: string | null;
  sku: string | null;
  unit: string | null;
  /** Net quantity consumed (positive), in the supply's stock unit. */
  quantity: number;
}

export interface ProductionSessionConsumption {
  movement_count: number;
  distinct_supplies: number;
  supplies: ProductionSessionSupply[];
  orders_started: number;
}

export interface ProductionSession {
  id: number;
  store_id: number;
  user_id: number;
  user: { id: number; first_name: string | null; last_name: string | null } | null;
  /** Plant the operator produces in (null = store without plants). */
  plant_id: number | null;
  plant: { id: number; name: string } | null;
  /** Business day of the session (`YYYY-MM-DD`, store timezone). */
  business_date: string;
  status: 'open' | 'closed';
  state: ProductionSessionState;
  /** Server start time: the elapsed time is always counted from it. */
  started_at: string;
  ended_at: string | null;
  closing_notes: string | null;
  consumption: ProductionSessionConsumption;
}

/** `GET /store/production-sessions/current`. */
export interface ProductionSessionCurrent {
  /** Today's business day in the store timezone (`YYYY-MM-DD`). */
  today: string;
  /** Server time of the response, to sync the stopwatch clock. */
  server_now: string;
  session: ProductionSession | null;
  /** Default plant of the store (marked one, or the first active): shown as «(por defecto)», never preselected with 2+ plants. */
  default_plant_id: number | null;
  /** QUI-1013 fase 2: 2+ active plants for the user → the plant must be chosen. */
  requires_plant_choice?: boolean;
  /** Active plants (of the user) to choose from when starting the session. */
  plants: ProductionSessionPlant[];
}

/** Active plant offered when starting the session. */
export interface ProductionSessionPlant {
  id: number;
  name: string;
  code?: string | null;
  is_default: boolean;
}
