import { formatPanelDateTime } from '../../../../../shared/utils/date.util';

/** QUI-1288 — sesión de caja tal como la devuelve `sales/cash-session-options`. */
export interface CashSessionOptionRow {
  id: number;
  cash_register_id: number;
  register_name: string | null;
  status: string;
  opened_at: string;
  closed_at: string | null;
  opened_by_name: string | null;
}

/** «Caja 1 · #42 · 17/12/2026 08:00 · Ana» (abierta si aún no cierra). */
export function cashSessionOptionLabel(s: CashSessionOptionRow, tz: string): string {
  const parts = [
    s.register_name || 'Caja',
    `#${s.id}`,
    formatPanelDateTime(s.opened_at, tz),
  ];
  if (s.opened_by_name) parts.push(s.opened_by_name);
  if (s.status === 'open') parts.push('abierta');
  return parts.join(' · ');
}
