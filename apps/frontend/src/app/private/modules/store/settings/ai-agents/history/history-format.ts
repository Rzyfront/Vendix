import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

const DATE_TIME: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' };

export function formatHistoryDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('es-CO', panelHour(DATE_TIME));
}

export function agentLabel(key: string | null | undefined): string {
  return key === 'vex' ? 'Vex' : key === 'vexi' ? 'Vexi' : '—';
}
