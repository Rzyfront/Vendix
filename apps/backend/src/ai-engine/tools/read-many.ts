import { mapWithConcurrency } from '../../common/ai-ingest/extraction/batching';
import type { RegisteredTool } from './interfaces/tool.interface';
import { parallelReadsCap } from './parallel-reads';

/**
 * Reads that answer about several records in ONE call. The list is a loop over
 * the tool's own handler, one element at a time: every element goes through the
 * same store scope and the same «no existe» as a single read, so a foreign id
 * is never confirmed. Without the list argument the tool is what it always was.
 */
interface ReadManySpec {
  /** New list argument: `order_ids`, `periods`. */
  list: string;
  max: number;
  /** Arguments each element sets; the call may not mix them with the list. */
  sets: string[];
  /** Single-record arguments that make no sense with a list. */
  singleOnly?: string[];
  /**
   * One element at a time: the single read is not free of writes (an open cash
   * session reads the store settings, which fills in missing defaults).
   */
  serial?: true;
  /** What the elements are, in Spanish and plural: «órdenes». */
  noun: string;
  items: Record<string, unknown>;
}

const MAX_IDS = 20;
const MAX_PERIODS = 6;
/**
 * Room for the elements of one answer. With the envelope the agent loop adds it
 * stays under `WHOLE_LIST_MAX_CHARS`, so the model always gets the list whole:
 * past that it would be stored and re-read page by page.
 */
export const READ_MANY_ROOM_CHARS = 14_500;

const ids = (
  key: string,
  noun: string,
  extra: Partial<ReadManySpec> = {},
): ReadManySpec => ({
  list: `${key}s`,
  max: MAX_IDS,
  sets: [key],
  noun,
  items: { type: 'number' },
  ...extra,
});

const periods = (presets: boolean): ReadManySpec => ({
  list: 'periods',
  max: MAX_PERIODS,
  sets: ['date_from', 'date_to', ...(presets ? ['date_preset'] : [])],
  noun: 'periodos',
  items: { type: 'object' },
});

export const READ_MANY: Readonly<Record<string, ReadManySpec>> = {
  get_customer_history: ids('customer_id', 'clientes'),
  get_order: ids('order_id', 'órdenes'),
  get_order_timeline: ids('order_id', 'órdenes'),
  get_product_pricing: ids('product_id', 'productos', {
    singleOnly: ['product_variant_id'],
  }),
  get_supplier_summary: ids('supplier_id', 'proveedores'),
  get_receivable: ids('receivable_id', 'cuentas'),
  get_payable: ids('payable_id', 'cuentas'),
  get_cash_session_close_report: ids('session_id', 'sesiones de caja', {
    serial: true,
  }),
  list_cash_session_movements: ids('session_id', 'sesiones de caja', {
    serial: true,
  }),
  get_sales_report: periods(true),
  get_top_products: periods(true),
  analyze_report: periods(false),
};

/**
 * Elements of every list in this worker share these slots, whatever the turn or
 * the store: a list of 20 never opens 20 rounds of queries at once. Same
 * switches as the parallel reads: with the caps at 1, one element at a time.
 */
let running = 0;
const queue: Array<() => void> = [];
async function withSlot<T>(work: () => Promise<T>): Promise<T> {
  while (running >= parallelReadsCap('GLOBAL'))
    await new Promise<void>((resolve) => queue.push(resolve));
  running++;
  try {
    return await work();
  } finally {
    running--;
    queue.shift()?.();
  }
}

const parse = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

const failed = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as Record<string, unknown>).error === 'string';

function readMany(tool: RegisteredTool, spec: ReadManySpec): RegisteredTool {
  const { list, max, sets, singleOnly = [], noun } = spec;
  const single = tool.handler!;
  const { properties, required = [], ...schema } = tool.parameters;
  const byId = spec.items.type !== 'object';
  const key = sets[0];
  // Only an id tool stops requiring its argument: the list can replace it.
  const mustHaveOne = byId && (required as string[]).includes(key);
  const reject = (error: string, next_step: string) =>
    JSON.stringify({ error, error_code: 'INVALID_ARGS', next_step });

  return {
    ...tool,
    description: `${tool.description} Para varios ${noun}, pasa ${list} (hasta ${max}) en UNA sola llamada en vez de repetirla. Si no caben todos, pending_${list} trae los que faltan por pedir.`,
    parameters: {
      ...schema,
      properties: {
        ...properties,
        [list]: {
          type: 'array',
          maxItems: max,
          description: `Hasta ${max} ${noun} en una sola llamada${byId ? `; reemplaza a ${key}` : ', para compararlos; reemplaza a las fechas sueltas'}. Cada uno responde por aparte.`,
          items: byId
            ? spec.items
            : {
                type: 'object',
                properties: Object.fromEntries(
                  sets.map((name) => {
                    const { description: _text, ...rest } = properties[name];
                    return [name, rest];
                  }),
                ),
              },
        },
      },
      ...(required.length && {
        required: (required as string[]).filter(
          (name) => !mustHaveOne || name !== key,
        ),
      }),
    },
    handler: async (args, context) => {
      const hasKey = args[key] !== undefined && args[key] !== null;
      const listed: unknown[] = Array.isArray(args[list]) ? args[list] : [];
      // An empty list next to the single argument is just an unused optional.
      if (args[list] == null || (!listed.length && hasKey)) {
        if (mustHaveOne && !hasKey)
          return reject(
            `Falta el campo obligatorio "${key}" (o "${list}" para varios).`,
            `Pasa ${key}, o ${list} si son varios.`,
          );
        const { [list]: _unused, ...own } = args;
        return single(own, context);
      }
      const { [list]: _list, ...shared } = args;
      const mixed = singleOnly.find((name) => shared[name] != null);
      if (mixed)
        return reject(
          `"${mixed}" solo se usa con un ${key}, no con ${list}.`,
          `Llama aparte ese ${key} con su ${mixed}.`,
        );
      for (const name of sets) delete shared[name];
      const elements = [
        ...new Map(
          // Both given: the single id is one more of the list, never dropped.
          (byId && hasKey ? [args[key], ...listed] : listed).map((item) => [
            JSON.stringify(item),
            item,
          ]),
        ).values(),
      ];
      if (!elements.length)
        return reject(`"${list}" llegó vacío.`, `Pasa al menos un elemento.`);
      if (elements.length > max)
        return reject(
          `Caben hasta ${max} ${noun} por llamada y llegaron ${elements.length}.`,
          `Parte la lista en grupos de ${max}.`,
        );

      // Characters read so far. Once they no longer fit, the rest is not read.
      let used = 0;
      const size = (item: unknown) => JSON.stringify(item).length + 1;
      const readOne = (
        input: Record<string, unknown>,
      ): Promise<Record<string, unknown>> =>
        withSlot(async () => {
          // A cancelled turn does not start what is left of the list.
          context.signal?.throwIfAborted();
          try {
            const value = parse(await single(input, context));
            return failed(value) ? value : { result: value };
          } catch (error) {
            if (context.signal?.aborted) throw error;
            const status = (
              error as { getStatus?: () => number }
            ).getStatus?.();
            return status === 404
              ? { error: 'No existe en esta tienda.' }
              : { error: 'No se pudo consultar. Reintenta solo este.' };
          }
        });
      const read = await mapWithConcurrency(
        elements,
        spec.serial ? 1 : parallelReadsCap('OBJECTIVE'),
        async (element): Promise<Record<string, unknown> | null> => {
          if (used > READ_MANY_ROOM_CHARS) return null;
          const own = byId
            ? { [key]: element }
            : (element as Record<string, unknown>);
          const item = { ...own, ...(await readOne({ ...shared, ...own })) };
          if (size(item) <= READ_MANY_ROOM_CHARS) used += size(item);
          return item;
        },
      );

      // Complete elements only, in the order asked, while they fit. One that
      // does not fit even alone is left out: asked by itself it is delivered,
      // and the usual compaction gives the model a reader for it.
      const results: Array<Record<string, unknown>> = [];
      const pending: unknown[] = [];
      let room = READ_MANY_ROOM_CHARS;
      let full = false;
      read.forEach((item, index) => {
        const alone = elements.length === 1;
        const oversized = !!item && size(item) > READ_MANY_ROOM_CHARS;
        if (item && !oversized && size(item) > room) full = true;
        if (item && (alone || (!oversized && !full))) {
          results.push(item);
          room -= size(item);
        } else {
          pending.push(elements[index]);
          if (!item) full = true;
        }
      });

      const errors = results.filter(failed);
      // Nothing came back: an error like a single read's, not an empty success.
      if (!pending.length && errors.length === results.length) {
        const { error, error_code, next_step } = errors[0];
        return JSON.stringify({
          error: `No se pudo consultar ninguno de los ${results.length} ${noun}: ${String(error)}`,
          ...(error_code ? { error_code } : {}),
          next_step:
            next_step ?? `Verifica los datos de ${list} y vuelve a intentarlo.`,
          results,
        });
      }
      return JSON.stringify({
        read_many: true,
        requested: elements.length,
        found: results.length - errors.length,
        ...(errors.length && {
          failed: errors.length,
          note: 'Los que traen error no se leyeron: dilo, no los des por revisados.',
        }),
        // One partial page makes the whole answer partial, as in a single read.
        ...(results.some(
          ({ result }) =>
            (result as { truncated?: unknown } | null)?.truncated === true,
        ) && { truncated: true }),
        // Not `truncated`: what came is complete, the rest was just not asked.
        ...(pending.length && {
          [`pending_${list}`]: pending,
          next_step: `Faltan ${pending.length} de ${elements.length} ${noun} que no cupieron: están en pending_${list}. ${
            results.length > 1
              ? `Pídelos ahora con ${list} en grupos de hasta ${results.length}, todos en un mismo paso`
              : 'Pídelos ahora de a uno, todos en un mismo paso'
          }; no los des por revisados.`,
        }),
        results,
      });
    },
  };
}

/** Adds the list argument to the tools of a factory that take several records. */
export function withReadMany(tools: RegisteredTool[]): RegisteredTool[] {
  return tools.map((tool) =>
    Object.prototype.hasOwnProperty.call(READ_MANY, tool.name)
      ? readMany(tool, READ_MANY[tool.name])
      : tool,
  );
}

/** A call with its list: it already reads several at once on its own. */
export function isReadManyCall(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  return (
    Object.prototype.hasOwnProperty.call(READ_MANY, toolName) &&
    Array.isArray(args[READ_MANY[toolName].list])
  );
}

/** A several-records answer, whatever the envelope the agent loop put on it. */
export function isReadManyResult(result: string): boolean {
  const value = parse(result) as {
    read_many?: unknown;
    data?: { read_many?: unknown };
  } | null;
  return value?.read_many === true || value?.data?.read_many === true;
}
