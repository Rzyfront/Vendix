import { AGENT_OFFLINE_AFTER_MS } from '../vendix-print.constants';
import { PaperKind, paperKindOf } from './print-paper.util';

export interface PrintRouteScope {
  kds_id: number | null;
  cash_register_id: number | null;
}

/** Un equipo vinculado, con lo que eligió. */
export interface PrintPlaceAgent {
  id: number;
  name: string;
  kind: string;
  last_seen_at: Date | null;
  only_cash_register_ids: number[];
  only_kds_ids: number[];
  only_user_ids: number[];
}

/** Una impresora a la que se le puede mandar algo, y su equipo. */
export interface PrintPlace {
  id: number;
  name: string;
  paper_width_mm: number;
  is_available: boolean;
  agent: PrintPlaceAgent;
}

/** `places`: la impresora de la regla y las que además sacan una copia. */
export interface ActivePrintRoute extends PrintRouteScope {
  copies: number | null;
  places: PrintPlace[];
}

/** Un equipo en «Todo» o de respaldo, solo con sus impresoras en uso. */
export interface GeneralPrintAgent extends PrintPlaceAgent {
  prints_all: boolean;
  is_backup: boolean;
  roll_printer_id: number | null;
  sheet_printer_id: number | null;
  printers: Omit<PrintPlace, 'agent'>[];
}

/** De dónde sale una hoja. Lo ausente no limita: una comanda no tiene caja. */
export interface SheetOrigin {
  kds_id?: number | null;
  cash_register_id?: number | null;
  user_id?: number | null;
}

/** Por qué una hoja sale donde sale, en orden de precedencia. */
export type PrintSource = 'rule' | 'choice' | 'all' | 'register' | 'backup' | 'browser';

export interface PrintDecision {
  source: PrintSource;
  copies: number | null;
  places: PrintPlace[];
}

/**
 * Regla que aplica a un destino: primero la de su estación o caja; si no hay,
 * la general del documento. Sin ninguna devuelve `null`.
 */
export function pickPrintRoute<T extends PrintRouteScope>(
  routes: readonly T[],
  scope: Partial<PrintRouteScope>,
): T | null {
  const kdsId = scope.kds_id ?? null;
  const registerId = scope.cash_register_id ?? null;
  const specific = routes.find(
    (r) =>
      (kdsId !== null && r.kds_id === kdsId) ||
      (registerId !== null && r.cash_register_id === registerId),
  );
  return (
    specific ??
    routes.find((r) => r.kds_id === null && r.cash_register_id === null) ??
    null
  );
}

/** «Desde dónde»: ¿este equipo recibe lo que viene de ahí? */
export function acceptsFrom(agent: PrintPlaceAgent, origin: SheetOrigin): boolean {
  const allowed = (only: number[], id: number | null | undefined) =>
    only.length === 0 || id === undefined || (id !== null && only.includes(id));
  return (
    allowed(agent.only_cash_register_ids, origin.cash_register_id) &&
    allowed(agent.only_kds_ids, origin.kds_id) &&
    allowed(agent.only_user_ids, origin.user_id)
  );
}

/** Las reglas, sin las impresoras de un equipo que no recibe de ahí. */
export const routesFrom = (routes: ActivePrintRoute[], origin: SheetOrigin): ActivePrintRoute[] =>
  routes
    .map((route) => ({ ...route, places: route.places.filter((p) => acceptsFrom(p.agent, origin)) }))
    .filter((route) => route.places.length > 0);

export const isPlaceOnline = ({ agent }: PrintPlace, now = Date.now()): boolean =>
  agent.last_seen_at !== null && now - agent.last_seen_at.getTime() < AGENT_OFFLINE_AFTER_MS;

/** Equipo conectado y con la impresora a la vista. */
export const isPlaceReady = (place: PrintPlace, now = Date.now()): boolean =>
  place.is_available && isPlaceOnline(place, now);

/** La impresora de «Todo» para ese papel: la elegida o la primera que sirva. */
export function generalPlace(agent: GeneralPrintAgent, paper: PaperKind): PrintPlace | null {
  const chosen = paper === 'sheet' ? agent.sheet_printer_id : agent.roll_printer_id;
  const fits = agent.printers.filter((p) => paperKindOf(p.paper_width_mm) === paper);
  const printer = fits.find((p) => p.id === chosen) ?? fits[0];
  return printer ? { ...printer, agent } : null;
}

export function backupPlace(general: GeneralPrintAgent[], paper: PaperKind): PrintPlace | null {
  const backup = general.find((agent) => agent.is_backup);
  return backup ? generalPlace(backup, paper) : null;
}

/**
 * EL lugar que decide dónde sale una hoja. Precedencia (QUI-1494):
 *
 *  1. la regla de su estación o caja;
 *  2. lo que eligió un equipo para ese documento (la regla general);
 *  3. los equipos en «Todo»;
 *     `inherited`: la regla de tickets, solo para una cuenta o reserva que nadie
 *     eligió y que ningún equipo en «Todo» recibe;
 *  4. `register`: la impresora de tickets de la caja, solo para la comanda que sale
 *     sola (QUI-1484);
 *  5. el equipo de respaldo;
 *  6. el navegador de quien imprime.
 *
 * El respaldo reemplaza además al principal que no puede imprimir ahora mismo, si él
 * sí puede y no saca ya una copia. Lo que ya está en la cola lo pasa
 * `PrintJobsService.moveToBackup`.
 */
export function decidePrint(options: {
  route: ActivePrintRoute | null;
  inherited?: ActivePrintRoute | null;
  general: GeneralPrintAgent[];
  paper: PaperKind;
  origin: SheetOrigin;
  register?: ActivePrintRoute | null;
  now?: number;
}): PrintDecision {
  const { general, paper, origin, register, now } = options;
  const backup = backupPlace(general, paper);
  const all = general
    .filter((agent) => agent.prints_all && acceptsFrom(agent, origin))
    .flatMap((agent) => generalPlace(agent, paper) ?? []);
  const route = options.route ?? (all.length === 0 ? options.inherited : null);

  let decision: PrintDecision;
  if (route) {
    const own = route.kds_id !== null || route.cash_register_id !== null;
    decision = { source: own ? 'rule' : 'choice', copies: route.copies, places: route.places };
  } else if (all.length > 0) {
    decision = { source: 'all', copies: null, places: all };
  } else if (register) {
    decision = { source: 'register', copies: register.copies, places: register.places };
  } else if (backup) {
    return { source: 'backup', copies: null, places: [backup] };
  } else {
    return { source: 'browser', copies: null, places: [] };
  }

  const [main, ...others] = decision.places;
  if (
    backup &&
    !isPlaceReady(main, now) &&
    isPlaceReady(backup, now) &&
    // Con otro papel la hoja no cabe: la de la regla decide si sale directo.
    paperKindOf(main.paper_width_mm) === paper &&
    !decision.places.some((place) => place.agent.id === backup.agent.id)
  ) {
    return { source: 'backup', copies: decision.copies, places: [backup, ...others] };
  }
  return decision;
}
