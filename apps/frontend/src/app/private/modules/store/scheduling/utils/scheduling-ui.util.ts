/**
 * Piezas de UI compartidas por Programación y Agenda (agenda-unificada F1):
 * filtros del dropdown, accesos a la configuración de cada módulo y colores
 * por estado.
 */
import type { StickyHeaderActionButton } from '../../../../../shared/components/sticky-header/sticky-header.component';
import type {
  DropdownAction,
  FilterConfig,
} from '../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import { agendaUrl } from '../scheduling-tabs';
import { SHOW_CANCELLED_KEY } from './cancelled-visibility.util';
import type {
  SchedulingSources,
  SchedulingStatusGroup,
} from '../interfaces/scheduling.interface';

/** Color (token) por grupo de estado, para los badges de tabla y tarjeta. */
export const STATUS_GROUP_COLOR: Record<SchedulingStatusGroup, string> = {
  pending: 'var(--color-warning)',
  confirmed: 'var(--color-info)',
  in_progress: 'var(--color-primary)',
  completed: 'var(--color-success)',
  cancelled: 'var(--color-text-muted)',
  no_show: 'var(--color-error)',
};

/**
 * Filtros del dropdown. Cada filtro aparece solo si aporta: el de tipo con
 * dos fuentes o más, el de personal cuando hay proveedores y el de
 * responsables cuando hay tareas.
 */
export function buildSchedulingFilters(
  sources: SchedulingSources | null,
  options: { withDateRange: boolean; withShow: boolean },
): FilterConfig[] {
  if (!sources) return [];
  const filters: FilterConfig[] = [];
  if (options.withShow) {
    filters.push({
      key: 'show',
      label: 'Mostrar',
      type: 'select',
      options: [
        { value: '', label: 'Próximos (desde hoy)' },
        { value: 'all', label: 'Todo, lo más reciente primero' },
      ],
      helpText: 'Con un rango de fechas manda el rango.',
    });
  }
  if (sources.types.length > 1) {
    filters.push({
      key: 'types',
      label: 'Tipo',
      type: 'multi-select',
      options: sources.types.map((t) => ({ value: t.value, label: t.label })),
      placeholder: 'Todos los tipos',
    });
  }
  filters.push({
    key: 'status_groups',
    label: 'Estado',
    type: 'multi-select',
    options: sources.status_groups.map((s) => ({ value: s.value, label: s.label })),
    placeholder: 'Todos los estados',
    // Canceladas ocultas por defecto: la casilla las muestra (no acota datos).
    checkbox: { key: SHOW_CANCELLED_KEY, label: 'Mostrar canceladas' },
  });
  if (sources.staff.length) {
    filters.push({
      key: 'staff_ids',
      label: 'Personal',
      type: 'multi-select',
      options: sources.staff.map((s) => ({ value: String(s.id), label: s.name })),
      placeholder: 'Todo el personal',
      helpText: 'Los pedidos programados y las tareas no tienen personal asignado.',
    });
  }
  if (sources.assignees?.length) {
    filters.push({
      key: 'assignee_ids',
      label: 'Responsable de tareas',
      type: 'multi-select',
      options: sources.assignees.map((a) => ({ value: String(a.id), label: a.name })),
      placeholder: 'Todos los responsables',
      helpText: 'Solo filtra las tareas.',
    });
  }
  if (options.withDateRange) {
    // La agenda mira hacia adelante: «Esta semana / mes / año» llegan hasta el
    // cierre del periodo, no hasta hoy como en reportes.
    filters.push({ key: 'date', label: 'Fecha', type: 'date-range', calendar: true, emptyWhenUnset: true, presetRange: 'fullPeriod' });
  }
  return filters;
}

/**
 * Accesos a la configuración y pantallas propias de cada módulo. La `action`
 * es la ruta de destino (o un id que la pantalla resuelve).
 */
export function schedulingConfigActions(flags: {
  bookings: boolean;
  scheduled: boolean;
  service: boolean;
}): DropdownAction[] {
  const actions: DropdownAction[] = [];
  if (flags.bookings) {
    actions.push(
      // Configuración de disponibilidad: pestaña Configuración de Agenda.
      { label: 'Equipo de servicio', icon: 'user-cog', action: agendaUrl('configuracion', 'equipo') },
      { label: 'Disponibilidad', icon: 'calendar-clock', action: agendaUrl('configuracion', 'disponibilidad') },
      { label: 'Cola de atención', icon: 'users', action: agendaUrl('cola') },
      { label: 'Horario de la tienda', icon: 'clock', action: agendaUrl('configuracion', 'horario') },
      { label: 'Solicitudes de reagenda', icon: 'inbox', action: '/admin/reservations/reschedule-requests' },
      { label: 'Solicitudes de pago', icon: 'receipt', action: '/admin/reservations/payment-requests' },
      { label: 'Exportar reservas', icon: 'download', action: 'export-bookings' },
    );
    if (flags.service) {
      actions.push(
        { label: 'Recordatorios', icon: 'bell', action: '/admin/reservations/reminders' },
        { label: 'Estaciones', icon: 'warehouse', action: '/admin/services/stations' },
      );
    }
  }
  if (flags.scheduled) {
    actions.push(
      { label: 'Producción del día', icon: 'chef-hat', action: '/admin/scheduled-orders/day' },
      { label: 'Insumos del día', icon: 'package', action: '/admin/scheduled-orders/production' },
    );
  }
  return actions;
}

/**
 * Acceso directo y visible a la configuración de prestadores desde
 * Programación y Agenda: el `id` es la ruta (mismas pantallas de Reservas).
 */
export const PROVIDER_CONFIG_HEADER_ACTIONS: StickyHeaderActionButton[] = [
  { id: agendaUrl('configuracion', 'equipo'), label: 'Equipo de servicio', icon: 'user-cog', variant: 'outline' },
  { id: agendaUrl('configuracion', 'disponibilidad'), label: 'Disponibilidad', icon: 'calendar-clock', variant: 'outline' },
];

/** Botón «Reagendas (n)» de la cabecera: lleva a la cola de solicitudes. */
export function rescheduleRequestsAction(count: number, visible: boolean): StickyHeaderActionButton {
  return {
    id: '/admin/reservations/reschedule-requests',
    label: count > 0 ? `Reagendas (${count})` : 'Reagendas',
    icon: 'inbox',
    variant: 'outline',
    visible,
    title:
      count > 0
        ? `Tienes ${count} solicitud(es) de reagenda pendiente(s)`
        : 'No hay solicitudes de reagenda pendientes',
  };
}
