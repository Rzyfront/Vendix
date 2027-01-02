import type { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import {
  APPROVED_STATE_ARG,
  type RegisteredTool,
} from '../../../../ai-engine/tools/interfaces/tool.interface';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  type ArgRule,
  givenArgs,
  NotApprovable,
  paidInOrder,
  SHOWN_ARGS,
  TOLD,
} from '../../vendix-whatsapp-assistant/approval-details';
import { mcpActionGroup } from '../catalog/mcp-catalog';
import { HIDDEN } from '../catalog/mcp-output';

type Args = Record<string, unknown>;
type Rules = Readonly<Record<string, ArgRule>>;

export const DO_IT_IN_VENDIX = 'Eso se hace en Vendix.';

const text = (label: string, ...fields: string[]): ArgRule => ({
  label,
  as: 'text',
  fields,
});

interface ChangeRules {
  /** Cada dato que acepta y dónde lo ve la persona. Otro dato se rechaza. */
  args: Rules;
  /** Datos del resumen de la herramienta que se dicen de otra forma. */
  hides?: readonly string[];
  /** Su «antes» trae datos personales: la IA solo los ve si la conexión los permite. */
  personal?: true;
  /**
   * Datos anidados que se aceptan enteros, sin revisar ruta por ruta: su resumen
   * muestra cada valor que cambia. Tampoco se les quitan vacíos.
   */
  whole?: readonly string[];
  /** Largo máximo del resumen, si no es el general, y qué decir al pasarlo. */
  max_summary?: number;
  too_long?: string;
}

/** Los explica ya la aprobación por WhatsApp, dato por dato. */
const SHARED = [
  'create_product',
  'update_product',
  'deactivate_product',
  'update_product_price',
  'set_prices',
  'create_variant',
  'update_variant',
  'assign_products_to_category',
  'assign_products_to_brand',
  'create_promotion',
  'activate_promotion',
  'create_coupon',
  'adjust_stock',
  'create_stock_transfer',
  'create_order',
  'manage_order_items',
  'ship_order',
  'deliver_order_items',
  'convert_quotation_to_order',
  'create_purchase_orders',
] as const;

/** Flujos: las reglas de la IA son largas y se muestran completas. */
const FLOW_SUMMARY = {
  max_summary: 30_000,
  too_long:
    'Este cambio del flujo es demasiado largo para mostrarlo completo en una sola aprobación. Cambia menos cosas a la vez o hazlo en el editor de flujos de Vendix.',
} as const;

/** `definition` entra completa: su resumen lista cada valor que cambia. */
const FLOW_DEFINITION = { ...FLOW_SUMMARY, whole: ['definition'] } as const;

const FLOW_REF: Rules = { definition_id: TOLD, definition_key: TOLD };

const LIST_FIELDS: Rules = {
  'items[].id': TOLD,
  'items[].name': TOLD,
  'items[].description': TOLD,
  'items[].is_featured': TOLD,
};

/**
 * Únicos cambios que una IA externa puede proponer (QUI-1385). Lista cerrada:
 * una herramienta nueva no llega aquí sola, y una prueba compara estos datos
 * con los que de verdad recibe cada una. Nada que mueva dinero, facture, toque
 * nómina, borre, quite o anule; ni lo que su resumen no explica completo.
 */
export const MCP_CHANGES: Readonly<Record<string, ChangeRules>> = {
  ...Object.fromEntries(SHARED.map((name) => [name, { args: SHOWN_ARGS[name] }])),
  // Sin datos fiscales: régimen y retención se cambian en Vendix.
  upsert_customer: {
    args: {
      customer_id: TOLD,
      first_name: text('Nombres'),
      last_name: text('Apellidos'),
      legal_name: text('Razón social'),
      email: text('Correo'),
      phone: text('Teléfono'),
      document_type: text('Tipo de documento'),
      document_number: text('Documento'),
      person_type: text('Tipo de persona'),
    },
    personal: true,
  },
  add_customer_note: {
    args: {
      customer_id: TOLD,
      body: text('Nota'),
      is_pinned: text('Fijada'),
    },
    // Viene cortada: se muestra la nota completa.
    hides: ['nota'],
  },
  // Sin responsable ni oportunidad: el resumen solo diría su número interno.
  create_crm_task: {
    args: {
      title: TOLD,
      description: text('Detalle'),
      due_at: TOLD,
      customer_id: TOLD,
    },
  },
  complete_crm_task: { args: { task_id: TOLD }, hides: ['status'] },
  save_categories: { args: LIST_FIELDS },
  save_brands: { args: { ...LIST_FIELDS, 'items[].state': TOLD } },
  // Flujos (QUI-1547): publicar no borra nada y archivar se puede deshacer.
  workflows_draft_from_description: {
    args: { name: TOLD, description: TOLD, definition: TOLD },
    ...FLOW_DEFINITION,
  },
  workflows_update_draft: {
    // La fecha del borrador solo evita pisar un cambio ajeno.
    args: { ...FLOW_REF, definition: TOLD, expected_draft_updated_at: TOLD },
    ...FLOW_DEFINITION,
  },
  workflows_publish_definition: {
    args: { ...FLOW_REF, changelog: TOLD },
    ...FLOW_SUMMARY,
  },
  workflows_create_from_template: { args: { template_key: TOLD }, ...FLOW_SUMMARY },
  workflows_set_state: { args: { ...FLOW_REF, action: TOLD } },
  // Review r21 (m11): sin assigned_to_user_ids (list_store_users está prohibido en MCP
  // y sondear IDs de personal expondría nombres con personal_data: false).
  workflows_set_chat_trigger: {
    args: {
      ...FLOW_REF,
      only_unassigned: TOLD,
      tags_any: TOLD,
      tags_all: TOLD,
      segments_any: TOLD,
      keywords: TOLD,
      first_message_only: TOLD,
      'hours.mode': TOLD,
      'hours.days': TOLD,
      'hours.from': TOLD,
      'hours.to': TOLD,
      include_opt_out: TOLD,
      debounce_seconds: TOLD,
      'silence.after_human_reply': TOLD,
      'silence.after_human_minutes': TOLD,
      'silence.when_assigned': TOLD,
      'silence.keywords': TOLD,
      clear: TOLD,
    },
    ...FLOW_SUMMARY,
  },
  workflows_set_priority: { args: { ids: TOLD } },
};

const has = (name: string): boolean =>
  Object.prototype.hasOwnProperty.call(MCP_CHANGES, name);

/** La lista, otra vez comprobada: solo cambios que muestran antes qué harán. */
export function proposableTool(
  registry: Pick<AIToolRegistry, 'get'>,
  name: string,
): RegisteredTool | null {
  if (!has(name) || mcpActionGroup(name) !== 'change') return null;
  const tool = registry.get(name);
  return tool?.name === name &&
    tool.requiresConfirmation === true &&
    typeof tool.preview === 'function' &&
    !!tool.requiredPermissions?.length &&
    !tool.readOnly &&
    !tool.clientSide &&
    !tool.orgPanelOnly &&
    !tool.irreversible &&
    !tool.fiscalResponsibility &&
    // Pasaría por HTTP con la sesión de la persona, que aquí no existe.
    tool.effectTransport !== 'http'
    ? tool
    : null;
}

/** El esquema, sin los datos que esta conexión no acepta. */
export function proposableParameters(tool: RegisteredTool): Args {
  const roots = new Set(
    Object.keys(MCP_CHANGES[tool.name].args).map((path) => path.split(/[.[]/)[0]),
  );
  const parameters = tool.parameters as Args;
  return {
    ...parameters,
    properties: Object.fromEntries(
      Object.entries((parameters.properties ?? {}) as Args).filter(([key]) =>
        roots.has(key),
      ),
    ),
  };
}

/** Un dato vacío no pide nada, y así tampoco puede borrar el que ya estaba. */
export function dropEmpty<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.filter((item) => !isEmpty(item)).map(dropEmpty) as T;
  }
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => !isEmpty(item))
      .map(([key, item]) => [key, dropEmpty(item)]),
  ) as T;
}

/** `dropEmpty`, menos en los datos que se aceptan enteros (`fields: []` es parte del flujo). */
export function cleanArgs(action: string, given: Args): Args {
  const out = dropEmpty(given);
  for (const key of MCP_CHANGES[action]?.whole ?? []) {
    if (key in out) out[key] = given[key];
  }
  return out;
}

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === 'string' && !value.trim()) ||
  (Array.isArray(value) && value.length === 0);

/** `null`: se puede proponer. Si no, qué decirle a la IA. */
export function refusedArgs(action: string, args: Args): string | null {
  const { args: rules } = MCP_CHANGES[action];
  const unknown =
    APPROVED_STATE_ARG in args ||
    givenArgs(args, rules).some(([path]) => !rules[path]);
  if (unknown) {
    return `Hay datos que no se pueden cambiar por esta conexión: se cambian en Vendix. Aquí se aceptan: ${Object.keys(rules).join(', ')}.`;
  }
  // Una lectura sin datos personales los tapa: guardarlos así los borraría.
  if (MCP_CHANGES[action].whole?.some((key) => JSON.stringify(args[key] ?? null).includes(HIDDEN))) {
    return `La definición trae textos ocultos (${HIDDEN}) y guardarlos así borraría el dato real. Para cambiarlo por aquí, la conexión necesita el permiso de datos personales, que se da en Vendix.`;
  }
  if (args.mode === 'remove') {
    return `Quitar productos de una marca o una categoría no va por esta conexión. ${DO_IT_IN_VENDIX}`;
  }
  // Con el correo se entra a la tienda en línea y se recupera la contraseña.
  if (action === 'upsert_customer' && args.customer_id && args.email) {
    return `El correo de un cliente que ya existe no se cambia por esta conexión. ${DO_IT_IN_VENDIX}`;
  }
  return null;
}

/**
 * Lo que solo se sabe leyendo la tienda. Se revisa al proponer y otra vez al
 * aprobar. Lanza `NotApprovable`.
 */
export async function assertChangeData(
  action: string,
  args: Args,
  db: Pick<StorePrismaService, 'orders' | 'accounts_receivable' | 'order_items'>,
): Promise<void> {
  if (action !== 'manage_order_items') return;
  const order_id = Number(args.order_id);
  if ((await paidInOrder(order_id, db)) !== 0) {
    throw new NotApprovable(`Esa orden ya tiene pagos. ${DO_IT_IN_VENDIX}`);
  }
  // La herramienta reemplaza todos los renglones: lo que falte, se quita.
  const wanted = countUnits(Array.isArray(args.items) ? args.items : []);
  const now = countUnits(
    await db.order_items.findMany({
      where: { order_id, cancelled_at: null },
      select: {
        product_id: true,
        product_variant_id: true,
        product_name: true,
        quantity: true,
      },
    }),
  );
  for (const [key, quantity] of now) {
    if ((wanted.get(key) ?? 0) < quantity) {
      throw new NotApprovable(
        `Quitar productos de una orden no va por esta conexión. ${DO_IT_IN_VENDIX}`,
      );
    }
  }
}

function countUnits(rows: readonly unknown[]): Map<string, number> {
  const units = new Map<string, number>();
  for (const row of rows as Args[]) {
    const product_id = Number(row.product_id) || 0;
    // Uno escrito a mano no tiene producto: lo distingue su nombre.
    const key = product_id
      ? `${product_id}:${Number(row.product_variant_id) || 0}`
      : `:${String(row.product_name ?? '').trim()}`;
    units.set(key, (units.get(key) ?? 0) + (Number(row.quantity) || 0));
  }
  return units;
}
