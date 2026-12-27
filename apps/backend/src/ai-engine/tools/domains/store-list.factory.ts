import { createHash } from 'crypto';
import { canonicalJson } from '../../../domains/store/vexi/vexi-confirmation.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { normalizeSearchText } from '../../../common/utils/search-text.util';
import {
  RegisteredTool,
  ToolCompensation,
  ToolExecutionContext,
  ToolPreview,
} from '../interfaces/tool.interface';
import { toolFailure } from '../tool-error-guide';
import { pageParameters, pageRows } from '../tool-page';
import {
  approvedState,
  asideNote,
  bulkPreviewError,
  describeAside,
  INTERRUPTED,
  isRefusal,
  listLabels,
  MAX_BULK_ITEMS,
  notApplied,
  plural,
  SetAside,
  toolError,
} from './bulk-write.helpers';
import { describeError, toPositiveInt, toValidatedDto } from './tool-write-helpers';
import { writeSummary } from './write-summary';

/**
 * Las listas cortas de la tienda (categorías de gasto, cajas, temporadas…) se
 * consultan, crean y editan igual: una ficha dice qué tiene cada lista y esta
 * fábrica pone lo común. Hasta 100 elementos por aprobación, lo dudoso se
 * aparta con su razón, y solo se escribe por el servicio de la pantalla.
 *
 * No se llama `create…Tools` a propósito: eso la registraría como herramienta.
 */

export type ListRow = Record<string, any> & { id: number };
export type ListValues = Record<string, any>;
type Names = Map<number, string>;

export interface ListField {
  key: string;
  /** Como la ve la persona en la pantalla: «Precio base». */
  label: string;
  schema: Record<string, unknown>;
  /** Obligatorio al crear. */
  required?: boolean;
  /** `null` lo deja vacío. Sin esto, un `null` es «no lo cambies». */
  nullable?: boolean;
  createOnly?: boolean;
  editOnly?: boolean;
  /** Topes que el validador de argumentos no revisa. */
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: { test: RegExp; reason: string };
  /** Valor de hoy en la fila; por defecto `row[key]`. */
  from?: (row: ListRow) => unknown;
  /** Con qué se compara, cuando el servicio le agrega algo propio (un id). */
  compare?: (value: any) => unknown;
  /** El dato como lo guarda el servicio (mayúsculas, sin espacios…). */
  clean?: (value: any) => unknown;
  /** Id de otra lista: se muestra su nombre y el que no esté se aparta. */
  lookup?: { load: (ids: number[]) => Promise<Names>; missing: string };
  /**
   * Datos compuestos (precios por día, opciones…): los nombres que hacen falta
   * para revisarlos y escribirlos, leídos una vez por pedido.
   */
  refs?: (values: any[]) => Promise<any>;
  /** Une lo pedido con lo que ya tenía la fila, cuando no se manda completo. */
  merge?: (value: any, current: ListRow | null, refs: any) => unknown;
  problem?: (value: any, refs: any, current: ListRow | null) => string | null;
  /** Cómo se escribe en la tarjeta; `other` es el valor con que se compara. */
  text?: (value: any, other: any, refs: any, row: ListRow | null) => string;
  /**
   * Lista que se manda completa: el nombre con que se reconoce cada elemento.
   * Con esto la tarjeta dice cuáles se quitan. Un `lookup` ya trae los nombres.
   */
  itemName?: (item: any) => string;
  /** Por qué deshacer no devuelve este campo (p. ej. cuál es el predeterminado). */
  noUndo?: string;
}

export interface PlannedLine {
  key: string;
  id: number | null;
  name: string;
  /** Lo pedido, ya limpio. En una edición, solo lo que cambia. */
  values: ListValues;
  /** Lo que había en esos mismos campos. */
  before: ListValues;
  current: ListRow | null;
  dto: any;
}

export interface CheckContext {
  /** El pedido tal cual: `values` ya no trae lo que es igual a lo guardado. */
  input: ListValues;
  rows: ListRow[];
  /** Los elementos del mismo pedido que ya pasaron. */
  planned: PlannedLine[];
}

export interface Retire {
  permission: string;
  run: (id: number, context: ToolExecutionContext) => Promise<unknown>;
}

export interface UndoExtra {
  left: ListValues;
  back: ListValues;
}

export interface StoreListSpec {
  domain: string;
  /** Nombre de la lista en singular y plural: «caja», «cajas». */
  one: string;
  many: string;
  feminine?: boolean;
  /** Filas de ESTA tienda, por el servicio de la pantalla. */
  load: () => Promise<ListRow[]>;
  name: (row: ListRow) => string;
  /** Bloqueo por tipo de negocio, el mismo de la pantalla. */
  gate?: () => Promise<string | null>;
  read?: {
    tool: string;
    description: string;
    permissions: string[];
    synonyms: string[];
    /** Lo que se devuelve además de `id`. */
    columns: (row: ListRow) => ListValues;
    /** Texto donde se busca; por defecto, el nombre. */
    searchIn?: (row: ListRow) => string;
    isActive?: (row: ListRow) => boolean;
    /** Filtros propios; con ellos se lee de `loadWith` y no de `load`. */
    filters?: Record<string, Record<string, unknown>>;
    loadWith?: (args: Record<string, any>) => Promise<ListRow[]>;
    /** Qué se dice con la lista (p. ej. plantillas para poder crear). */
    extra?: () => Promise<ListValues>;
  };
  save?: {
    tool: string;
    description: string;
    createPermission: string;
    updatePermission: string;
    synonyms: string[];
    fields: ListField[];
    dto: { create: new () => any; update: new () => any };
    /** Campos que no se repiten en la lista. */
    unique?: Array<{ key: string; label: string }>;
    /** Aviso fijo de la tarjeta: «se comparte con las demás tiendas». */
    note?: string;
    fiscalResponsibility?: 'standard' | 'strict';
    /** Herramienta con la que se comprueba lo guardado. */
    checkWith: string;
    /** Cuerpo del servicio cuando no es igual a lo pedido. */
    toCreate?: (values: ListValues) => ListValues;
    toUpdate?: (values: ListValues, current: ListRow) => ListValues;
    /** Regla propia: la razón por la que se aparta, o `null`. */
    check?: (
      line: Omit<PlannedLine, 'dto'>,
      context: CheckContext,
    ) => string | null | Promise<string | null>;
    /** Aviso propio de un elemento que sí entra. `rows`: la lista de hoy. */
    warn?: (line: PlannedLine, rows: ListRow[]) => string | null;
    /**
     * Guardar reemplaza el registro entero con lo leído (precios, opciones):
     * se vuelve a leer justo antes para no pisar un cambio simultáneo.
     */
    replaces?: boolean;
    create: (
      dto: any,
      context: ToolExecutionContext,
      values: ListValues,
    ) => Promise<any>;
    update: (
      id: number,
      dto: any,
      context: ToolExecutionContext,
      /** Lo pedido sin pasar por el cuerpo, para lo que va por otra ruta. */
      values: ListValues,
    ) => Promise<any>;
    /**
     * Desactivar (`is_active: false`) cuando la pantalla lo hace por otra ruta
     * y con otro permiso que editar.
     */
    retire?: Retire;
    /**
     * Dato que cambia por su cuenta con la edición: cómo queda (`left`) y qué
     * hay que devolver (`back`). Si ya no está como quedó, no se deshace.
     */
    undoExtra?: (row: ListRow, values: ListValues) => UndoExtra | undefined;
    /** Cómo se retira lo recién creado. Nunca borra de forma definitiva. */
    undoCreated?: Retire;
  };
}

interface AsideRow extends SetAside {
  key?: string;
}

interface Plan {
  rows: ListRow[];
  lines: PlannedLine[];
  aside: AsideRow[];
  names: Map<string, Names>;
  refs: Map<string, any>;
}

/** Lo firmado por elemento: huella de lo que mostró la tarjeta y su nombre. */
type ApprovedLines = Record<string, [string, string]>;

interface UndoSnapshot {
  edits: Array<{ id: number; name: string; before: ListValues; after: ListValues; extra?: UndoExtra }>;
  creates: Array<{ name: string; after: ListValues }>;
}

const isEmpty = (value: unknown) =>
  value === null || value === undefined || value === '';

/** Forma única para comparar: «10.00» y 10, o una fecha con y sin hora. */
function canonical(value: unknown): unknown {
  if (isEmpty(value)) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object') {
    // Decimal de la base: su texto es el número.
    if (typeof (value as any).toNumber === 'function') {
      return Number((value as any).toNumber());
    }
    return Object.fromEntries(
      Object.entries(value as object)
        .filter(([, entry]) => !isEmpty(entry))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    );
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return text.slice(0, 10);
    // «007» es un código y no el número 7.
    return /^-?(0|[1-9]\d*)(\.\d+)?$/.test(text) ? Number(text) : text;
  }
  return value;
}

export const sameValue = (a: unknown, b: unknown): boolean =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** Mismo nombre para una persona: sin mayúsculas, tildes ni espacios de más. */
const nameKey = (value: unknown): string =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/**
 * No depende del orden de las claves: el lote guarda el pedido en una columna
 * JSONB y Postgres las reordena. Primero se pasa a JSON por los Decimal y Date.
 */
const fingerprint = (value: unknown): string =>
  createHash('sha256')
    .update(canonicalJson(JSON.parse(JSON.stringify(value))))
    .digest('hex')
    .slice(0, 20);

const holds = (permission: string): boolean => {
  const context = RequestContextService.getContext();
  const held = context?.permissions?.length
    ? context.permissions
    : (context?.roles ?? []);
  return held.includes(permission);
};

/** Con otro tipo de error la persona solo vería un mensaje genérico. */
const undoRefused = (message: string) =>
  new VendixHttpException(ErrorCodes.SYS_CONFLICT_001, message);

/** Ids de la respuesta guardada, que puede llegar recortada: van de primeras. */
function idsIn(output: string, key: string): number[] {
  const list = output.match(new RegExp(`"${key}":\\[([\\d,]*)\\]`))?.[1];
  return list ? list.split(',').filter(Boolean).map(Number) : [];
}

function defaultText(value: unknown): string {
  if (isEmpty(value)) return 'vacío';
  if (typeof value === 'boolean') return value ? 'sí' : 'no';
  if (Array.isArray(value)) return value.map(defaultText).join(', ') || 'vacío';
  if (typeof value === 'object') {
    const plain = canonical(value);
    return typeof plain === 'object' ? JSON.stringify(plain) : String(plain);
  }
  return String(value);
}

/** Primer problema del dato, en palabras de la persona. */
function fieldProblem(field: ListField, value: any): string | null {
  const label = field.label.toLowerCase();
  if (typeof value === 'number') {
    if (field.min !== undefined && value < field.min)
      return `${label} no puede ser menor que ${field.min}`;
    if (field.max !== undefined && value > field.max)
      return `${label} no puede ser mayor que ${field.max}`;
  }
  if (
    typeof value === 'string' &&
    field.maxLength !== undefined &&
    value.length > field.maxLength
  )
    return `${label} pasa de ${field.maxLength} caracteres`;
  if (typeof value === 'string' && field.pattern && !field.pattern.test.test(value))
    return field.pattern.reason;
  return null;
}

export function buildStoreListTools(spec: StoreListSpec): RegisteredTool[] {
  const out: RegisteredTool[] = [];
  if (spec.read) out.push(readTool(spec, spec.read));
  if (spec.save) out.push(saveTool(spec, spec.save));
  return out;
}

function readTool(
  spec: StoreListSpec,
  read: NonNullable<StoreListSpec['read']>,
): RegisteredTool {
  return {
    name: read.tool,
    domain: spec.domain,
    version: '1',
    description: read.description,
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Parte del nombre o código.' },
        ...read.filters,
        ...(read.isActive && {
          include_inactive: {
            type: 'boolean',
            description: 'true para ver también lo inactivo.',
          },
        }),
        ...pageParameters(50),
      },
    },
    discovery: { synonyms: read.synonyms },
    requiredPermissions: read.permissions,
    readOnly: true,
    handler: async (args) => {
      try {
        const blocked = await spec.gate?.();
        if (blocked) return toolError(blocked);
        const wanted = normalizeSearchText(args?.search);
        const all = await (read.loadWith?.(args ?? {}) ?? spec.load());
        const active = read.isActive;
        const visible =
          active && args?.include_inactive !== true ? all.filter(active) : all;
        const searchIn = read.searchIn ?? spec.name;
        const found = wanted
          ? visible.filter((row) =>
              normalizeSearchText(searchIn(row)).includes(wanted),
            )
          : visible;
        const { rows, page } = pageRows(found, args, 50);
        const hidden = all.length - visible.length;
        return JSON.stringify({
          rows: rows.map((row) => ({ id: row.id, ...read.columns(row) })),
          ...page,
          ...(hidden > 0 && {
            inactivos: `Hay ${hidden} sin mostrar por estar inactivos; se ven con include_inactive=true.`,
          }),
          ...(await read.extra?.()),
        });
      } catch (error) {
        return JSON.stringify(toolFailure(error, spec.domain));
      }
    },
  };
}

function saveTool(
  spec: StoreListSpec,
  save: NonNullable<StoreListSpec['save']>,
): RegisteredTool {
  const target = spec.many[0].toUpperCase() + spec.many.slice(1);
  const byKey = new Map(save.fields.map((field) => [field.key, field]));
  const fresh = spec.feminine ? 'Nueva' : 'Nuevo';
  const count = (total: number) => plural(total, spec.one, spec.many);

  /** ¿Esta edición desactiva por la ruta propia de la pantalla? */
  const retires = (values: ListValues) =>
    !!save.retire && values.is_active === false;

  async function applyEdit(
    id: number,
    dto: ListValues,
    context: ToolExecutionContext,
    values: ListValues,
  ): Promise<void> {
    if (!retires(values)) {
      await save.update(id, dto, context, values);
      return;
    }
    // Primero lo que se puede negar: si no se desactiva, nada cambia.
    await save.retire!.run(id, context);
    const { is_active: _done, ...rest } = dto;
    if (!Object.keys(rest).length) return;
    const { is_active: _asked, ...others } = values;
    try {
      await save.update(id, rest, context, others);
    } catch (error) {
      // Ya quedó inactivo: no puede contarse como «no se guardó».
      throw new Error(`${spec.one} ${id} inactivo sin sus otros cambios: ${error}`);
    }
  }

  const valueOf = (field: ListField, row: ListRow) =>
    field.from ? field.from(row) : row[field.key];

  const same = (key: string, a: unknown, b: unknown) => {
    const compare = byKey.get(key)!.compare;
    const part = (value: unknown) =>
      compare && !isEmpty(value) ? compare(value) : value;
    return sameValue(part(a), part(b));
  };

  function textOf(
    plan: Plan,
    key: string,
    value: unknown,
    other: unknown,
    row: ListRow | null,
  ): string {
    const field = byKey.get(key)!;
    if (isEmpty(value)) return 'vacío';
    if (field.lookup) {
      const names = plan.names.get(key);
      return (Array.isArray(value) ? value : [value])
        .map((id) => names?.get(Number(id)) ?? `id ${id}`)
        .join(', ');
    }
    return field.text
      ? field.text(value, other, plan.refs.get(key), row)
      : defaultText(value);
  }

  /** Lo que ve la persona de un elemento: un cambio por campo, o el alta entera. */
  function changesOf(plan: Plan, line: PlannedLine): ToolPreview['changes'] {
    const keys = Object.keys(line.values);
    if (line.id === null) {
      return [
        {
          field: `item_${line.key}`,
          label: `${fresh}: ${line.name}`,
          from: 'No existe',
          to: keys
            .map(
              (key) =>
                `${byKey.get(key)!.label}: ${textOf(plan, key, line.values[key], undefined, null)}`,
            )
            .join(' · '),
        },
      ];
    }
    return keys.map((key) => ({
      field: `item_${line.key}.${key}`,
      label: `${line.name} · ${byKey.get(key)!.label}`,
      from: textOf(plan, key, line.before[key], line.values[key], line.current),
      to: textOf(plan, key, line.values[key], line.before[key], line.current),
    }));
  }

  async function planItem(
    input: ListValues,
    key: string,
    rows: ListRow[],
    plan: Plan,
  ): Promise<PlannedLine | string> {
    const editing = input.id !== undefined && input.id !== null;
    const id = editing ? toPositiveInt(input.id) : null;
    const current = id ? rows.find((row) => row.id === id) : undefined;
    if (editing && !current) return `no hay ${spec.one} con ese id en esta tienda`;
    if (!holds(editing ? save.updatePermission : save.createPermission))
      return `tu rol no permite ${editing ? 'editar' : 'crear'} ${spec.many}`;
    if (current && plan.lines.some((line) => line.id === current.id))
      return 'está dos veces en el pedido';

    const unknown = Object.keys(input)
      .filter((field) => field !== 'id' && input[field] !== undefined)
      .sort()
      .find((field) => !byKey.has(field));
    if (unknown) return `el dato «${unknown}» no se puede cambiar desde aquí`;

    const values: ListValues = {};
    // En el orden de la ficha y no en el del pedido, que cambia al guardarse.
    for (const known of save.fields) {
      const field = known.key;
      const raw = input[field];
      if (raw === undefined) continue;
      const text = typeof raw === 'string' ? raw.trim() : raw;
      if (isEmpty(text)) {
        if (known.nullable && current) values[field] = null;
        else if (raw === '' && (known.required || current))
          return `${known.label.toLowerCase()} no puede quedar vacío`;
        continue;
      }
      const value = known.clean ? known.clean(text) : text;
      const problem = fieldProblem(known, value);
      if (problem) return problem;
      if (known.lookup) {
        const names = plan.names.get(field)!;
        const missing = (Array.isArray(value) ? value : [value]).filter(
          (entry) => !names.has(Number(entry)),
        );
        // Lo que ya tenía puesto se respeta aunque hoy esté inactivo.
        if (missing.length && !(current && same(field, valueOf(known, current), value)))
          return `${known.lookup.missing} (id ${missing.join(', ')})`;
      }
      const refs = plan.refs.get(field);
      const whole = known.merge ? known.merge(value, current ?? null, refs) : value;
      const refused = known.problem?.(whole, refs, current ?? null);
      if (refused) return refused;
      values[field] = whole;
    }

    const before: ListValues = {};
    if (current) {
      for (const field of Object.keys(values)) {
        const was = valueOf(byKey.get(field)!, current);
        if (same(field, was, values[field])) delete values[field];
        else before[field] = was ?? null;
      }
      if (!Object.keys(values).length) return 'ya está así';
      const fixed = Object.keys(values).find((key) => byKey.get(key)!.createOnly);
      if (fixed)
        return `${byKey.get(fixed)!.label.toLowerCase()} no se cambia después de crear`;
      if (retires(values) && !holds(save.retire!.permission))
        return `tu rol no permite desactivar ${spec.many}`;
    } else {
      const missing = save.fields.filter(
        (field) => field.required && isEmpty(values[field.key]),
      );
      if (missing.length)
        return `falta ${missing.map((field) => field.label.toLowerCase()).join(', ')}`;
      const late = Object.keys(values).find((key) => byKey.get(key)!.editOnly);
      if (late)
        return `${byKey.get(late)!.label.toLowerCase()} solo se cambia después de crear`;
    }

    for (const { key: field, label } of save.unique ?? []) {
      const wanted = nameKey(values[field]);
      if (!wanted) continue;
      const matches = (value: unknown) => nameKey(value) === wanted;
      const taken = rows.find(
        (row) =>
          row.id !== current?.id && matches(valueOf(byKey.get(field)!, row)),
      );
      if (taken)
        return `ya hay ${spec.feminine ? 'una' : 'uno'} con ${label} «${values[field]}» (id ${taken.id})`;
      if (plan.lines.some((line) => matches(line.values[field])))
        return `${label} «${values[field]}» está dos veces en el pedido`;
    }

    const line = {
      key,
      id: current?.id ?? null,
      name: current ? spec.name(current) : labelOf(values, key),
      values,
      before,
      current: current ?? null,
    };
    const refused = await save.check?.(line, { input, rows, planned: plan.lines });
    if (refused) return refused;

    const body = current
      ? (save.toUpdate?.(values, current) ?? values)
      : (save.toCreate?.(values) ?? values);
    const checked = toValidatedDto(
      current ? save.dto.update : save.dto.create,
      body,
    );
    if (!checked.ok) return checked.message.replace(/\.$/, '');
    if (current) {
      // Un DTO parcial hereda los valores iniciales del de creación: sin esto,
      // cambiar el nombre también volvería a activar o a poner el orden en 0.
      for (const field of Object.keys(checked.dto))
        if (!(field in body)) delete (checked.dto as ListValues)[field];
    }
    return { ...line, dto: checked.dto };
  }

  const labelOf = (values: ListValues, key: string): string =>
    String(
      values.name ?? values.title ?? values.code ?? `elemento ${Number(key) + 1}`,
    );

  async function resolvePlan(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<{ plan: Plan } | { problem: string; nextStep?: string }> {
    if (!context?.store_id)
      return { problem: 'Esto se hace siempre dentro de una tienda.' };
    const items: any[] = Array.isArray(args?.items) ? args.items : [];
    if (!items.length)
      return { problem: `Falta decir qué ${spec.many} crear o cambiar (items).` };
    if (items.length > MAX_BULK_ITEMS)
      return {
        problem: `Caben hasta ${MAX_BULK_ITEMS} por aprobación y llegaron ${items.length}.`,
        nextStep: `Parte la lista en grupos de ${MAX_BULK_ITEMS} y propón el primero.`,
      };
    const blocked = await spec.gate?.();
    if (blocked) return { problem: blocked };

    const rows = await spec.load();
    const plan: Plan = {
      rows,
      lines: [],
      aside: [],
      names: new Map(),
      refs: new Map(),
    };
    const touched = new Set(items.map((item) => toPositiveInt(item?.id)));
    for (const field of save.fields) {
      if (!field.lookup && !field.refs) continue;
      const asked = items.some((item) => item && field.key in item);
      const seen = asked
        ? [
            ...items.map((item) => item?.[field.key]),
            ...rows
              .filter((row) => touched.has(row.id))
              .map((row) => valueOf(field, row)),
          ].filter((value) => !isEmpty(value))
        : [];
      if (field.lookup) {
        const ids = [...new Set(seen.flat().map(toPositiveInt))].filter(
          (id): id is number => id !== null,
        );
        plan.names.set(
          field.key,
          ids.length ? await field.lookup.load(ids) : new Map(),
        );
      }
      if (field.refs && asked) plan.refs.set(field.key, await field.refs(seen));
    }
    for (const [index, raw] of items.entries()) {
      const input: ListValues = raw && typeof raw === 'object' ? raw : {};
      const key = String(index);
      const result = await planItem(input, key, rows, plan);
      if (typeof result !== 'string') {
        plan.lines.push(result);
        continue;
      }
      const row = rows.find((entry) => entry.id === Number(input.id));
      plan.aside.push({
        key,
        label: row
          ? spec.name(row)
          : input.id
            ? `id ${input.id}`
            : labelOf(input, key),
        reason: result,
      });
    }
    return { plan };
  }

  /** «Opciones»: se quitan Rosada y Ajo. Solo en las listas que se mandan completas. */
  const removedFrom = (plan: Plan, line: PlannedLine): string[] =>
    Object.keys(line.before).flatMap((key) => {
      const field = byKey.get(key)!;
      const was = line.before[key];
      const now = line.values[key];
      if (!Array.isArray(was) || !Array.isArray(now)) return [];
      if (!field.itemName && !field.lookup) return [];
      const named = (item: unknown) =>
        field.itemName?.(item) ?? textOf(plan, key, item, undefined, line.current);
      const idOf = (item: unknown) =>
        field.itemName ? named(item).trim().toLowerCase() : String(item);
      const stays = new Set(now.map(idOf));
      const out = was.filter((item) => !stays.has(idOf(item))).map(named);
      return out.length
        ? [`en «${field.label}» se ${out.length === 1 ? 'quita' : 'quitan'} ${listLabels(out)}`]
        : [];
    });

  const warningOf = (plan: Plan, line: PlannedLine) =>
    [save.warn?.(line, plan.rows), ...removedFrom(plan, line)]
      .filter(Boolean)
      .join('; ') || null;

  const sign = (plan: Plan, line: PlannedLine) =>
    fingerprint([
      line.before,
      line.values,
      changesOf(plan, line),
      warningOf(plan, line),
    ]);

  /** La fila de ahora, o la razón por la que ya no se puede reemplazar. */
  async function reread(id: number, seen: ListRow): Promise<ListRow | string> {
    let row: ListRow | undefined;
    try {
      row = (await spec.load()).find((entry) => entry.id === id);
    } catch {
      return 'no pude volver a leerlo antes de guardar';
    }
    if (!row) return 'ya no está en la lista';
    // Cuál es el predeterminado puede cambiar por otro del mismo pedido.
    const changed = save.fields.some(
      (field) =>
        !field.noUndo &&
        !same(field.key, valueOf(field, seen), valueOf(field, row!)),
    );
    return changed ? 'alguien lo cambió mientras se guardaba' : row;
  }

  /** Deja solo lo que la persona vio en la tarjeta, tal como lo vio. */
  function keepApproved(plan: Plan, approved: ApprovedLines): void {
    plan.lines = plan.lines.filter((line) => {
      if (approved[line.key]?.[0] === sign(plan, line)) return true;
      plan.aside.push({
        key: line.key,
        label: line.name,
        reason: approved[line.key]
          ? 'cambió después de que se mostró la tarjeta'
          : 'no estaba en la tarjeta aprobada',
      });
      return false;
    });
  }

  async function preview(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<ToolPreview> {
    try {
      const resolved = await resolvePlan(args, context);
      if ('problem' in resolved)
        return bulkPreviewError(
          target,
          spec.domain,
          [resolved.problem, resolved.nextStep].filter(Boolean).join(' '),
        );
      const { plan } = resolved;
      if (!plan.lines.length)
        return bulkPreviewError(
          target,
          spec.domain,
          `No queda nada por aplicar. ${describeAside(plan.aside)}.`,
        );
      const created = plan.lines.filter((line) => line.id === null).length;
      const edited = plan.lines.length - created;
      const label = [
        created && `Crear ${count(created)}`,
        edited && `${created ? 'cambiar' : 'Cambiar'} ${count(edited)}`,
      ]
        .filter(Boolean)
        .join(' y ');
      const warnings = plan.lines.flatMap((line) => {
        const reason = warningOf(plan, line);
        return reason ? [{ label: line.name, reason }] : [];
      });
      const notes = [
        save.note,
        warnings.length ? `${describeAside(warnings)}.` : null,
        asideNote(plan.aside),
      ].filter(Boolean);
      return {
        status: notes.length ? 'warning' : 'ok',
        target: `${target}: ${listLabels(plan.lines.map((line) => line.name))}`,
        label,
        changes: plan.lines.flatMap((line) => changesOf(plan, line)),
        ...(notes.length && { message: notes.join(' ') }),
        domain: spec.domain,
        affectedRecords: plan.lines.length,
        approvedState: Object.fromEntries(
          plan.lines.map((line) => [line.key, [sign(plan, line), line.name]]),
        ),
      };
    } catch (error) {
      return bulkPreviewError(target, spec.domain, describeError(error).message);
    }
  }

  async function handler(
    args: Record<string, any>,
    context: ToolExecutionContext,
  ): Promise<string> {
    let plan: Plan;
    try {
      const approved = approvedState<ApprovedLines>(args);
      if (!approved)
        return notApplied('No hay una tarjeta aprobada para este cambio.');
      const resolved = await resolvePlan(args, context);
      if ('problem' in resolved)
        return notApplied(resolved.problem, resolved.nextStep);
      plan = resolved.plan;
      keepApproved(plan, approved);
    } catch (error) {
      // Hasta aquí solo se leyó.
      return notApplied(describeError(error).message);
    }

    const done: Array<{ id: number; line: PlannedLine }> = [];
    const unsure: string[] = [];
    for (const [index, line] of plan.lines.entries()) {
      if (context.signal?.aborted || unsure.length) {
        plan.aside.push(
          ...plan.lines
            .slice(index)
            .map(({ name }) => ({ label: name, reason: INTERRUPTED })),
        );
        break;
      }
      try {
        if (line.id === null) {
          const row = await save.create(line.dto, context, line.values);
          done.push({ id: Number(row?.id), line });
        } else {
          if (save.replaces) {
            const now = await reread(line.id, line.current!);
            if (typeof now === 'string') {
              plan.aside.push({ label: line.name, reason: now });
              continue;
            }
          }
          await applyEdit(line.id, line.dto, context, line.values);
          done.push({ id: line.id, line });
        }
      } catch (error) {
        const { message } = describeError(error);
        if (isRefusal(error))
          plan.aside.push({ label: line.name, reason: message.replace(/\.$/, '') });
        else unsure.push(line.name);
      }
    }

    const aside = plan.aside.length ? describeAside(plan.aside) : null;
    const doubt = unsure.length
      ? `No pude confirmar si quedó ${unsure[0]}. No lo repitas: compruébalo con ${save.checkWith}.`
      : null;
    if (!done.length) {
      return doubt
        ? toolError(doubt)
        : notApplied(`No se guardó nada. ${aside ?? ''}`.trim());
    }

    const created = done.filter(({ line }) => line.id === null);
    const edited = done.filter(({ line }) => line.id !== null);
    let after: ListRow[] | null = null;
    try {
      after = await spec.load();
    } catch {
      // Ya se guardó: una relectura fallida no es un cambio fallido.
    }
    const differs: string[] = [];
    const saved = done.map(({ id, line }) => {
      const row = after?.find((entry) => entry.id === id);
      const keys = Object.keys(line.values);
      if (!row) {
        differs.push(line.name);
        return { id, nombre: line.name };
      }
      if (
        keys.some(
          (key) => !same(key, valueOf(byKey.get(key)!, row), line.values[key]),
        )
      )
        differs.push(spec.name(row));
      return {
        id,
        nombre: spec.name(row),
        ...Object.fromEntries(
          keys.map((key) => [
            byKey.get(key)!.label,
            textOf(
              plan,
              key,
              valueOf(byKey.get(key)!, row),
              line.before[key],
              row,
            ),
          ]),
        ),
      };
    });
    const changed = (total: number, one: string, many: string) =>
      total ? [`${total === 1 ? one : many} ${count(total)}`] : [];
    return JSON.stringify({
      summary: writeSummary([
        {
          head: [
            ...changed(created.length, 'Se creó', 'Se crearon'),
            ...changed(edited.length, 'Se cambió', 'Se cambiaron'),
          ].join('. '),
        },
        ...(unsure.length
          ? [{ head: `${unsure.length} sin confirmar`, labels: unsure }]
          : []),
        ...(plan.aside.length
          ? [
              {
                head: `${plan.aside.length} no se ${plan.aside.length === 1 ? 'guardó' : 'guardaron'}`,
                labels: plan.aside.map(({ label }) => label),
                detail: aside!,
              },
            ]
          : []),
        ...(!after
          ? [{ head: 'No pude volver a leer lo guardado' }]
          : differs.length
            ? [
                {
                  head: `${differs.length} por revisar, no quedó como se pidió`,
                  labels: differs,
                },
              ]
            : []),
      ]),
      created_ids: created.map(({ id }) => id),
      updated_ids: edited.map(({ id }) => id),
      verificado: !!after && !differs.length,
      ...(differs.length && {
        revisar: after
          ? `Quedó distinto de lo pedido o no aparece en la lista: ${listLabels(differs)}.`
          : `Se guardó, pero no pude volver a leerlo. No lo repitas: compruébalo con ${save.checkWith}.`,
      }),
      ...(aside && { no_incluidos: aside }),
      ...(doubt && { sin_confirmar: doubt }),
      // De último: la copia guardada se recorta y los avisos van antes.
      quedo: saved,
    });
  }

  const compensate: ToolCompensation = {
    label: 'Volver a como estaba',
    capture: async (args, context) => {
      const approved = approvedState<ApprovedLines>(args);
      const resolved = await resolvePlan(args, context);
      if ('problem' in resolved || !approved) return null;
      const { plan } = resolved;
      keepApproved(plan, approved);
      const snapshot: UndoSnapshot = {
        edits: plan.lines
          .filter((line) => line.id !== null)
          .map((line) => ({
            id: line.id!,
            name: line.name,
            before: JSON.parse(JSON.stringify(line.before)),
            after: line.values,
            extra: save.undoExtra?.(line.current!, line.values),
          })),
        creates: save.undoCreated
          ? plan.lines
              .filter((line) => line.id === null)
              .map((line) => ({ name: line.name, after: line.values }))
          : [],
      };
      return snapshot.edits.length || snapshot.creates.length ? snapshot : null;
    },
    undo: async ({ snapshot, handlerOutput, context }) => {
      const { edits, creates } = snapshot as UndoSnapshot;
      const blocked = await spec.gate?.();
      if (blocked) throw undoRefused(blocked);
      const rows = new Map((await spec.load()).map((row) => [row.id, row]));
      const undone: string[] = [];
      const kept: AsideRow[] = [];
      const untouched = (row: ListRow, after: ListValues) =>
        Object.entries(after).every(([key, value]) =>
          same(key, valueOf(byKey.get(key)!, row), value),
        );
      const attempt = async (label: string, run: () => Promise<unknown>) => {
        try {
          await run();
          undone.push(label);
        } catch (error) {
          kept.push({ label, reason: describeError(error).message.replace(/\.$/, '') });
        }
      };

      const changed = new Set(idsIn(handlerOutput, 'updated_ids'));
      for (const edit of edits.filter(({ id }) => changed.has(id))) {
        const row = rows.get(edit.id);
        const leave = (reason: string) => kept.push({ label: edit.name, reason });
        if (!row) {
          leave('ya no está en la lista');
          continue;
        }
        if (!holds(save.updatePermission)) {
          leave(`tu rol no permite editar ${spec.many}`);
          continue;
        }
        // Lo que cambió solo puede no ser un dato de la ficha: el enlace.
        const moved = Object.entries(edit.extra?.left ?? {}).some(
          ([key, value]) => !sameValue(row[key], value),
        );
        if (moved || !untouched(row, edit.after)) {
          leave('se volvió a cambiar después');
          continue;
        }
        const back: ListValues = {};
        for (const [key, value] of Object.entries(edit.before)) {
          const field = byKey.get(key)!;
          if (field.noUndo) leave(field.noUndo);
          else if (isEmpty(value) && !field.nullable)
            leave(`${field.label.toLowerCase()} estaba vacío y no se puede volver a vaciar`);
          else back[key] = isEmpty(value) ? null : storedInput(field, value);
        }
        if (!Object.keys(back).length) continue;
        if (retires(back) && !holds(save.retire!.permission)) {
          leave(`tu rol no permite desactivar ${spec.many}`);
          continue;
        }
        if (save.replaces) {
          const now = await reread(edit.id, row);
          if (typeof now === 'string') {
            leave(now);
            continue;
          }
        }
        await attempt(edit.name, () => {
          const body = {
            ...(save.toUpdate?.(back, row) ?? back),
            ...edit.extra?.back,
          };
          const checked = toValidatedDto(save.dto.update, body);
          if (!checked.ok) throw new Error(checked.message);
          for (const key of Object.keys(checked.dto))
            if (!(key in body)) delete (checked.dto as ListValues)[key];
          return applyEdit(edit.id, checked.dto as ListValues, context, back);
        });
      }

      const pending = [...creates];
      for (const id of idsIn(handlerOutput, 'created_ids')) {
        const row = rows.get(id);
        const match = row
          ? pending.findIndex((entry) => untouched(row, entry.after))
          : -1;
        if (!row || match < 0) {
          kept.push({
            label: row ? spec.name(row) : `id ${id}`,
            reason: !row
              ? 'ya no está en la lista'
              : save.undoCreated
                ? 'se volvió a cambiar después'
                : 'lo creado se retira desde su pantalla',
          });
          continue;
        }
        pending.splice(match, 1);
        if (!holds(save.undoCreated!.permission)) {
          kept.push({ label: spec.name(row), reason: 'tu rol no permite retirarlo' });
          continue;
        }
        await attempt(spec.name(row), () => save.undoCreated!.run(id, context));
      }

      if (!undone.length)
        throw undoRefused(
          kept.length
            ? `No se deshizo nada. ${describeAside(kept)}.`
            : 'No se deshizo nada.',
        );
      return writeSummary([
        { head: 'Volvió a como estaba', labels: undone },
        ...(kept.length
          ? [
              {
                head: `${kept.length} sin deshacer`,
                labels: kept.map(({ label }) => label),
                detail: describeAside(kept),
              },
            ]
          : []),
      ]);
    },
  };

  return {
    name: save.tool,
    domain: spec.domain,
    version: '1',
    description: save.description,
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: `De 1 a ${MAX_BULK_ITEMS}. Con id cambia solo los datos enviados (null borra uno opcional); sin id crea.`,
          items: {
            type: 'object',
            properties: {
              id: { type: 'number', description: 'Solo para cambiar.' },
              ...Object.fromEntries(
                save.fields.map((field) => [field.key, describeField(field)]),
              ),
            },
          },
        },
      },
      required: ['items'],
    },
    discovery: { synonyms: save.synonyms },
    requiredPermissions: [...new Set([save.createPermission, save.updatePermission])],
    // Basta uno: cada elemento vuelve a exigir el suyo.
    permissionCheck: (held) =>
      held.includes(save.createPermission) || held.includes(save.updatePermission),
    requiresConfirmation: true,
    // `keepApproved` sets aside only the rows that moved after the card.
    revalidatesRows: true,
    ...(save.fiscalResponsibility && {
      fiscalResponsibility: save.fiscalResponsibility,
    }),
    preview,
    handler,
    compensate,
  };
}

/**
 * El valor guardado en la foto, como lo recibe el DTO: la base entrega los
 * decimales y las fechas como texto.
 */
function storedInput(field: ListField, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return value.slice(0, 10);
  return ['number', 'integer'].includes(String(field.schema.type))
    ? Number(value)
    : value;
}

function describeField(field: ListField): Record<string, unknown> {
  const hints = [
    field.schema.description ?? field.label,
    field.required && 'Obligatorio al crear',
    field.createOnly && 'Solo al crear',
    field.editOnly && 'Solo al cambiar',
  ].filter(Boolean);
  return { ...field.schema, description: `${hints.join('. ')}.` };
}
