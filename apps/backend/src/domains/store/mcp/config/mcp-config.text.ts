import { OPCIONES } from './mcp-config.options';

/** Cómo se escriben para la persona los valores que no son un texto simple. */

const DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

/** Datos que vienen dentro de una lista o de un grupo. */
const PALABRAS: Readonly<Record<string, string>> = {
  day_of_week: 'día',
  weekday: 'día',
  start_time: 'desde',
  end_time: 'hasta',
  block_order: 'bloque',
  blocks: 'horarios',
  is_active: 'activo',
  enabled: 'activo',
  works: 'trabaja',
  start: 'entrada',
  tolerance_minutes: 'minutos de tolerancia',
  mark_from: 'marca desde',
  mark_until: 'marca hasta',
  from_km: 'desde km',
  to_km: 'hasta km',
  price: 'precio',
  unit_type_id: 'tipo de habitación',
  season_id: 'temporada',
  hours_before: 'horas antes',
  penalty_type: 'se cobra por',
  penalty_value: 'valor',
  minutes_before: 'minutos antes',
  days_before: 'días antes',
  notify_staff: 'avisa al equipo',
  notify_customer: 'avisa al cliente',
  role_ids: 'roles',
  user_ids: 'personas',
  mode: 'modo',
  percent: 'porcentaje',
  fixed_amount: 'valor fijo',
  mapping_key: 'movimiento',
  account_id: 'cuenta',
  name: 'nombre',
  format_code: 'formato',
  minor_amount_basis: 'cuantías menores según',
  format: 'formato',
  copies: 'copias',
  margin_mm: 'margen (mm)',
  printable_width_mm: 'ancho imprimible (mm)',
};

/** Valores internos que la persona reconoce con otro nombre. */
const VALORES: Readonly<Record<string, string>> = {
  active: 'activo',
  inactive: 'inactivo',
  enabled: 'activo',
  disabled: 'inactivo',
  percentage: 'porcentaje',
  fixed: 'valor fijo',
  fixed_amount: 'valor fijo',
  percent: 'porcentaje',
  physical: 'física',
  online: 'en línea',
  hybrid: 'física y en línea',
  kiosko: 'kiosco',
  all: 'todo',
  some: 'lo que se elija',
  none: 'nada',
  small: 'pequeño',
  medium: 'mediano',
  large: 'grande',
  default: 'predeterminado',
  optional: 'opcional',
  required: 'obligatorio',
  MENSUAL: 'mensual',
  QUINCENAL: 'quincenal',
  SEMANAL: 'semanal',
  bimonthly: 'cada dos meses',
  four_monthly: 'cada cuatro meses',
  customer_tier: 'por cliente',
  sale_unit: 'por unidad de venta',
  manual: 'a mano',
  test: 'pruebas',
  production: 'producción',
};

/** Lo que escribió una persona se muestra tal cual, aunque diga «all». */
const TEXTO_LIBRE = /(^|_)(name|title|label|code|description|message|text|notes?|prefix)$/;

/** El nombre en pantalla de una opción, si lo tiene. */
export function nombrar(value: string, key = ''): string | undefined {
  const field = key.split('.').pop()!;
  if (TEXTO_LIBRE.test(field)) return undefined;
  return OPCIONES[field]?.[value] ?? VALORES[value];
}

const ES_DIA = /^(day_of_week|weekday)$/;

export function escribir(value: unknown, key = ''): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return value ? 'sí' : 'no';
  if (typeof value === 'number') {
    // Un año no es una cantidad: 2026 y no 2.026.
    if (/(^|_)year$/.test(key)) return String(value);
    if (ES_DIA.test(key)) return DIAS[value % 7] ?? String(value);
    return value.toLocaleString('es-CO', { maximumFractionDigits: 6 });
  }
  if (typeof value === 'string') {
    return nombrar(value, key) ?? value.replace(/^(\d{4}-\d{2}-\d{2})T00:00:00(\.0+)?Z$/, '$1');
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => escribir(item, key));
    return parts.join(parts.some((part) => part.includes(',')) ? ' · ' : ', ');
  }
  return Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined && item !== null)
    .map(([name, item]) => {
      const text = escribir(item, name);
      if (name === 'id') return text;
      const label = PALABRAS[name] ?? name.replace(/_/g, ' ');
      return `${label} ${typeof item === 'object' ? `(${text})` : text}`;
    })
    .join(', ');
}

/** Los valores guardados llegan en texto: el antes se escribe igual que el después. */
export function comoNumero(before: unknown, after: unknown): unknown {
  if (typeof after === 'number') {
    return typeof before === 'string' && before.trim() && !isNaN(Number(before))
      ? Number(before)
      : before;
  }
  if (Array.isArray(after) && Array.isArray(before)) {
    return before.map((item, index) => comoNumero(item, after[index] ?? after[0]));
  }
  if (!esObjeto(after) || !esObjeto(before)) return before;
  return Object.fromEntries(
    Object.entries(before).map(([key, item]) => [key, comoNumero(item, after[key])]),
  );
}

/** «5000.00» guardado y 5000 pedido son lo mismo. */
export function iguales(a: unknown, b: unknown): boolean {
  return JSON.stringify(parejo(a)) === JSON.stringify(parejo(b));
}

function parejo(value: unknown): unknown {
  if (value === undefined || value === '') return null;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) {
    // Un código con ceros a la izquierda no es una cantidad.
    return /^-?0\d/.test(value) ? value : Number(value);
  }
  if (Array.isArray(value)) return value.map(parejo);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, parejo(item)]),
  );
}

type Datos = Record<string, unknown>;
export const esObjeto = (value: unknown): value is Datos =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `cash_register.enabled`, `roles[].id` o `description|name` (el primero que haya). */
export function leerRuta(value: unknown, path: string): unknown {
  for (const option of path.split('|')) {
    const found = option
      .split('.')
      .reduce<unknown>((current, step) => {
        const list = step.endsWith('[]');
        const key = list ? step.slice(0, -2) : step;
        const next = Array.isArray(current)
          ? current.map((item) => (esObjeto(item) ? item[key] : undefined))
          : esObjeto(current)
            ? current[key]
            : undefined;
        return next;
      }, value);
    if (found !== undefined && found !== null && found !== '') return found;
  }
  return path.includes('|') ? undefined : leerExacto(value, path);
}

/** `null` y vacío también son una respuesta: no es lo mismo que no venir. */
function leerExacto(value: unknown, path: string): unknown {
  const steps = path.split('.');
  const last = steps.pop()!;
  const parent = steps.length ? leerRuta(value, steps.join('.')) : value;
  return esObjeto(parent) ? parent[last] : undefined;
}

export function ponerRuta(target: Datos, path: string, value: unknown): void {
  const steps = path.split('.');
  const last = steps.pop()!;
  let current = target;
  for (const step of steps) {
    if (!esObjeto(current[step])) current[step] = {};
    current = current[step] as Datos;
  }
  current[last] = value;
}

/** «Orden actual: Efectivo, Datáfono.»: al ordenar, lo que se reemplaza. */
export const enOrden =
  (nombre = 'name') =>
  (actual: unknown): string => {
    const names = (Array.isArray(actual) ? actual : [])
      .map((row) => leerRuta(row, nombre))
      .filter(Boolean);
    return names.length ? `Orden actual: ${names.join(', ')}.` : '';
  };
