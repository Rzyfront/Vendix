import type { CostExit } from './cost-exit';

/** QUI-1402 — una devolución sacó o entró mercancía sin mover dinero ni la venta. */
export const RETURN_DECISION_COST_EVENT = 'return_decision.accounting.cost';

export interface ReturnDecisionCostEvent {
  decision_id: number;
  order_number: string;
  organization_id: number;
  store_id: number;
  /** `delivered`: salió la reposición. `returned`: lo devuelto volvió a la venta. */
  movement: 'delivered' | 'returned';
  total_cost: number;
  /** QUI-1419 — en `returned`, de qué salidas es ese costo. */
  cost_exits?: CostExit[];
  /** QUI-1419 — cuándo se movió la mercancía: el asiento va ese día aunque entre después. */
  occurred_at: Date;
  user_id?: number;
}
