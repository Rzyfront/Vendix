import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';
import { StoreLookupsService } from '../../store-lookups.service';
import { pesos, toNumberOrNull } from './bulk-write.helpers';
import { ListField, ListRow, PlannedLine } from './store-list.factory';

/** Campos y textos que se repiten en las listas de la tienda. */

/** Lo que casi toda lista necesita además de su propio servicio. */
export interface StoreListDeps {
  lookups: StoreLookupsService;
  moduleGate: StoreModuleGateService;
}

/** Cierre común de las fichas que guardan. */
export const SAVE_RULES =
  'Hasta 100 por aprobación; lo dudoso se aparta con su razón. Va como único paso de propose_write_batch, para que se pueda deshacer. Devuelve lo que quedó guardado, leído de nuevo, y lo apartado.';

export const text = (
  key: string,
  label: string,
  maxLength: number,
  extra: Partial<ListField> = {},
): ListField => ({
  key,
  label,
  schema: { type: 'string' },
  maxLength,
  ...extra,
});

export const nameField = (maxLength: number): ListField =>
  text('name', 'Nombre', maxLength, { required: true });

export const description = (maxLength: number): ListField =>
  text('description', 'Descripción', maxLength, { nullable: true });

export const flag = (
  key: string,
  label: string,
  extra: Partial<ListField> = {},
): ListField => ({ key, label, schema: { type: 'boolean' }, ...extra });

export const active = (extra: Partial<ListField> = {}): ListField =>
  flag('is_active', 'Activo', extra);

export const integer = (
  key: string,
  label: string,
  min: number,
  max: number,
  extra: Partial<ListField> = {},
): ListField => ({
  key,
  label,
  schema: { type: 'integer' },
  min,
  max,
  ...extra,
});

export const money = (
  key: string,
  label: string,
  extra: Partial<ListField> = {},
): ListField => ({
  key,
  label,
  schema: { type: 'number' },
  min: 0,
  max: 9_999_999_999,
  text: (value) => pesos(Number(value)),
  ...extra,
});

/** Opción de una lista cerrada, con el nombre que ve la persona. */
export const choice = (
  key: string,
  label: string,
  options: Record<string, string>,
  extra: Partial<ListField> = {},
): ListField => ({
  key,
  label,
  schema: {
    type: 'string',
    enum: Object.keys(options),
    description: `${label}: ${Object.entries(options)
      .map(([value, name]) => `${value} = ${name}`)
      .join(', ')}`,
  },
  text: (value) => options[String(value)] ?? String(value),
  ...extra,
});

export const color = (): ListField =>
  text('color', 'Color', 7, {
    schema: { type: 'string', description: 'Color como #1E88E5' },
    pattern: {
      test: /^#[0-9A-Fa-f]{6}$/,
      reason: 'el color debe ir como #1E88E5',
    },
    clean: (value) => String(value).toUpperCase(),
  });

export const location = (
  key: string,
  label: string,
  lookups: StoreLookupsService,
  extra: Partial<ListField> = {},
): ListField => ({
  key,
  label,
  schema: {
    type: 'number',
    description: `${label} (id de get_inventory_locations)`,
  },
  lookup: {
    load: (ids) => lookups.locations(ids),
    missing: 'esa bodega no existe en esta tienda o está inactiva',
  },
  ...extra,
});

export const marksDefault = (line: Pick<PlannedLine, 'values'>): boolean =>
  line.values.is_default === true;

/** Marcar uno por defecto desmarca el de hoy: se dice cuál antes de aprobar. */
export const replacesDefault =
  (what: string) =>
  (line: PlannedLine, rows: ListRow[]): string | null => {
    const today = rows.find((row) => row.is_default && row.id !== line.id);
    return marksDefault(line) && today
      ? `reemplaza a ${today.name} como ${what}, y Deshacer no lo devuelve`
      : null;
  };

export const personName = (
  person?: { first_name?: string | null; last_name?: string | null } | null,
): string | null =>
  [person?.first_name, person?.last_name].filter(Boolean).join(' ') || null;

export const amount = (value: unknown): number | null => toNumberOrNull(value);

export const day = (value: unknown): string | null =>
  value ? new Date(value as string).toISOString().slice(0, 10) : null;

/** Trae todas las páginas de una consulta paginada por el servicio. */
export async function allPages(
  read: (page: number, limit: number) => Promise<{ rows: any[]; total: number }>,
): Promise<ListRow[]> {
  const out: ListRow[] = [];
  for (let page = 1; page <= 100; page++) {
    const { rows, total } = await read(page, 100);
    out.push(...rows);
    if (!rows.length || out.length >= total) break;
  }
  return out;
}

/** Corre una regla del servicio y devuelve su mensaje, o `null` si pasa. */
export function ruleProblem(
  run: () => unknown,
  describe: (error: unknown) => { message: string },
): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return describe(error).message.replace(/\.$/, '');
  }
}
