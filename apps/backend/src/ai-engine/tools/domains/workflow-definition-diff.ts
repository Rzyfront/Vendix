/**
 * QUI-1547 · Every changed leaf of a flow definition, in readable Spanish, so
 * the person approves the complete change. Pure and deterministic: object keys
 * are walked in a fixed order (drafts come back from JSONB reordered).
 */

/** Prefix of the `field` of these lines: the approval summary shows them verbatim. */
export const FLOW_CHANGE_PREFIX = 'flow:';

export interface DefinitionChange {
  field: string;
  label: string;
  from: string | null;
  to: string | null;
}

/** Store names for the ids a WhatsApp trigger filters by. */
export interface FlowNames {
  tags?: ReadonlyMap<number, string>;
  segments?: ReadonlyMap<number, string>;
  users?: ReadonlyMap<number, string>;
}

const KEY_ES: Record<string, string> = {
  schema: 'Formato',
  key: 'Clave',
  name: 'Nombre',
  description: 'Descripción',
  subject: 'Registro asociado',
  entry: 'Reglas de entrada',
  no_repeat_hours: 'No repetir (horas)',
  start_roles: 'Roles que pueden iniciarlo',
  type: 'Tipo',
  label: 'Etiqueta visible',
  required: 'Obligatorio',
  help: 'Ayuda',
  visible_when: 'Visible cuando',
  start: 'Es la etapa inicial',
  outcome: 'Resultado',
  assignee: 'Responsable',
  kind: 'Clase',
  role_key: 'Rol',
  group_key: 'Grupo',
  user_id: 'Usuario',
  field: 'Campo',
  strategy: 'Reparto',
  quorum: 'Aprobaciones requeridas',
  form: 'Formulario',
  fields: 'Campos',
  agent: 'Responder con IA',
  rules: 'Reglas de la IA',
  resources: 'Recursos de la IA',
  max_tool_calls: 'Máximo de herramientas por turno',
  history_messages: 'Mensajes que lee',
  replies_cap: 'Tope de respuestas por chat',
  on_close: 'Al terminar',
  mode: 'Modo',
  ai: 'Paso de IA',
  task: 'Tarea',
  instructions: 'Instrucciones',
  inputs: 'Lee',
  outputs: 'Escribe',
  review: 'Revisión',
  on_error: 'Si falla',
  action: 'Acción',
  map: 'Datos de la acción',
  due: 'Plazo',
  hours: 'Horas',
  on: 'Cuando',
  to: 'Va a',
  when: 'Condición',
  require_comment: 'Exige comentario',
  event: 'Evento',
  whatsapp: 'Filtros de WhatsApp',
  only_unassigned: 'Solo chats sin asignar',
  assigned_to_user_ids: 'Solo chats asignados a',
  tags_any: 'Con alguna de las etiquetas',
  tags_all: 'Con todas las etiquetas',
  segments_any: 'De alguno de los segmentos',
  keywords: 'Palabras',
  first_message_only: 'Solo el primer mensaje',
  include_opt_out: 'Actuar aunque pida no recibir más',
  debounce_seconds: 'Espera antes de responder (segundos)',
  silence: 'Cuándo calla la IA',
  after_human_reply: 'Después de que escribe una persona',
  after_human_minutes: 'Minutos de silencio',
  when_assigned: 'Callar si el chat está asignado',
  days: 'Días',
  from: 'Desde',
};

const ITEM_ES: Record<string, string> = {
  stages: 'Etapa',
  fields: 'Campo',
  triggers: 'Inicio',
  transitions: 'Salida',
  tools: 'Herramienta',
  requirements: 'Requisito',
  options: 'Opción',
  branches: 'Rama',
  on_enter: 'Al entrar',
  on_exit: 'Al salir',
};

const VALUE_ES: Record<string, Record<string, string>> = {
  mode: {
    auto: 'automático',
    ask: 'pide aprobación',
    off: 'apagado',
    inside: 'dentro del horario',
    outside: 'fuera del horario',
  },
  on_close: {
    order: 'crea el pedido',
    booking: 'crea la reserva',
    quotation: 'crea la cotización',
    handoff: 'organiza los datos y pasa a una persona',
  },
  after_human_reply: {
    off: 'no calla',
    minutes: 'calla unos minutos',
    until_resumed: 'calla hasta que se reanude',
  },
};

const DAY_ES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

const ID_NAMES: Record<string, keyof FlowNames> = {
  tags_any: 'tags',
  tags_all: 'tags',
  segments_any: 'segments',
  assigned_to_user_ids: 'users',
};

const FIRST_KEYS = ['name', 'description', 'type', 'label', 'kind', 'event'];

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isObj(value)) {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function scalar(value: unknown, key: string, names: FlowNames): string {
  if (value === null) return '(nulo)';
  if (typeof value === 'boolean') return value ? 'sí' : 'no';
  if (key === 'days' && typeof value === 'number') return DAY_ES[value] ?? String(value);
  const table = ID_NAMES[key];
  if (table && typeof value === 'number') {
    return names[table]?.get(value) ?? `n.º ${value}`;
  }
  if (typeof value === 'string') {
    return value.trim() ? (VALUE_ES[key]?.[value] ?? value) : '(texto vacío)';
  }
  return Array.isArray(value) || isObj(value) ? stable(value) : String(value);
}

/** A leaf or a list of plain values; `undefined` = did not exist. */
function show(value: unknown, key: string, names: FlowNames): string | null {
  if (value === undefined) return null;
  if (Array.isArray(value)) {
    return value.length ? value.map((v) => scalar(v, key, names)).join(', ') : 'ninguno';
  }
  if (isObj(value) && Object.keys(value).length === 0) return 'sin ajustes';
  return scalar(value, key, names);
}

function identity(item: Record<string, unknown>, list: string, index: number): string {
  const id =
    list === 'triggers'
      ? [item.kind, item.event].filter(Boolean).join(':')
      : list === 'transitions'
        ? `${String(item.on)}→${String(item.to)}`
        : (item.key ?? item.capability ?? item.value ?? item.action);
  return typeof id === 'string' && id ? id : String(index + 1);
}

function keyed(list: unknown[], name: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  list.forEach((item, index) => {
    const base = identity(item as Record<string, unknown>, name, index);
    let id = base;
    for (let n = 2; out.has(id); n++) id = `${base}#${n}`;
    out.set(id, item as Record<string, unknown>);
  });
  return out;
}

function itemName(list: string, id: string, item: Record<string, unknown>): string {
  if (list === 'triggers') {
    if (item.event === 'whatsapp.message_received') return 'Mensaje de WhatsApp';
    return item.kind === 'manual' ? 'A mano' : id;
  }
  return String(item.name ?? item.label ?? id);
}

export function definitionChanges(
  before: unknown,
  after: unknown,
  names: FlowNames = {},
): DefinitionChange[] {
  const out: DefinitionChange[] = [];

  const leaf = (a: unknown, b: unknown, path: string, labels: string[], key: string) => {
    out.push({
      field: `${FLOW_CHANGE_PREFIX}${path}`,
      label: labels.join(' › ') || 'Definición',
      from: show(a, key, names),
      to: show(b, key, names),
    });
  };

  const walk = (a: unknown, b: unknown, path: string, labels: string[], key: string) => {
    if (stable(a) === stable(b)) return;
    const objects = (v: unknown) => v === undefined || isObj(v);
    if (objects(a) && objects(b)) {
      const left = (a ?? {}) as Record<string, unknown>;
      const right = (b ?? {}) as Record<string, unknown>;
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])]
        .filter((k) => left[k] !== undefined || right[k] !== undefined)
        .sort((x, y) => {
          const rank = (k: string) => (FIRST_KEYS.indexOf(k) + 1 || FIRST_KEYS.length + 1);
          return rank(x) - rank(y) || (x < y ? -1 : 1);
        });
      // An empty block that appears or disappears is a change too.
      if (keys.length === 0) return leaf(a, b, path, labels, key);
      for (const k of keys) {
        // A list of blocks names each item itself (`form.fields` is a plain list).
        const items = [left[k], right[k]].flatMap((v) => (Array.isArray(v) ? v : []));
        const isList = k in ITEM_ES && items.length > 0 && items.every(isObj);
        walk(
          left[k],
          right[k],
          path ? `${path}.${k}` : k,
          isList ? labels : [...labels, KEY_ES[k] ?? k],
          k,
        );
      }
      return;
    }
    const lists = (v: unknown) => v === undefined || (Array.isArray(v) && v.every(isObj));
    const size = ((a as unknown[] | undefined)?.length ?? 0) + ((b as unknown[] | undefined)?.length ?? 0);
    if (lists(a) && lists(b) && size > 0) {
      const left = keyed((a ?? []) as unknown[], key);
      const right = keyed((b ?? []) as unknown[], key);
      const prefix = ITEM_ES[key] ?? KEY_ES[key] ?? key;
      const ids = [...right.keys(), ...[...left.keys()].filter((id) => !right.has(id))];
      for (const id of ids) {
        const item = right.get(id) ?? left.get(id)!;
        walk(
          left.get(id),
          right.get(id),
          `${path}[${id}]`,
          [...labels, `${prefix} «${itemName(key, id, item)}»`],
          key,
        );
      }
      const common = (from: Map<string, unknown>, other: Map<string, unknown>) =>
        [...from.keys()].filter((id) => other.has(id));
      const was = common(left, right);
      const is = common(right, left);
      if (was.join('|') !== is.join('|')) {
        const named = (order: string[]) => order.map((id) => itemName(key, id, right.get(id)!));
        leaf(named(was), named(is), `${path}#orden`, [...labels, `Orden de ${prefix.toLowerCase()}`], 'order');
      }
      return;
    }
    leaf(a, b, path, labels, key);
  };

  walk(before, after, '', [], '');
  return out;
}
