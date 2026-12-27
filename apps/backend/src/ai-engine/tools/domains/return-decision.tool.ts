import { randomUUID } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateReturnDecisionDto } from '../../../domains/store/orders/order-flow/dto/return-decision.dto';
import type {
  ReturnDecisionService,
  ReturnLineOptions,
} from '../../../domains/store/orders/order-flow/services/return-decision.service';
import { RETURN_PRODUCT_ACTIONS } from '../../../domains/store/orders/order-flow/utils/return-decision.util';
import type { OrdersService } from '../../../domains/store/orders/orders.service';
import { customerName } from '../_adapters/order.adapter';
import type { RegisteredTool, ToolExecutionContext, ToolPreview } from '../interfaces/tool.interface';
import { describeToolError, toolFailure, toolNextStep } from '../tool-error-guide';

/** QUI-1402 — la pregunta que Vex le hace a la persona. Nunca la contesta por ella. */
export const RETURN_QUESTION =
  'Pregúntale a la persona «¿Qué hacemos con esta devolución?»: devolver el dinero, reponer el producto, dejar saldo a favor o que el cliente lo asuma. No elijas por ella ni lo deduzcas del motivo.';

const ACTIONS = ['decide', 'deliver', 'cancel'] as const;
type Action = (typeof ACTIONS)[number];
const DECISIONS = ['replace', 'customer_assumes'] as const;

const PRODUCT_LABEL: Record<string, string> = {
  restock: 'lo devuelto vuelve a la venta',
  write_off: 'lo devuelto queda como dañado',
  no_return: 'el producto no volvió',
};

/** Lo que `refund_order` necesita oír de la persona antes de mover dinero. */
export function refundDecisionProblem(args: Record<string, unknown>): string | null {
  const decision = args.return_decision;
  if (decision !== 'refund' && decision !== 'store_credit') {
    return `Falta que la persona elija qué hacemos con la devolución. ${RETURN_QUESTION} Reponer y «el cliente lo asume» se hacen con resolve_return.`;
  }
  if ((decision === 'store_credit') !== (args.refund_method === 'store_credit')) {
    return decision === 'store_credit'
      ? 'La persona eligió saldo a favor: usa refund_method "store_credit".'
      : 'La persona eligió devolver el dinero: elige con ella un método distinto de saldo a favor.';
  }
  return null;
}

/** Lo que admite cada renglón, para preguntar con datos y no a ciegas. */
export async function returnChoices(returns: ReturnDecisionService | undefined, orderId: number) {
  const options = await returns?.getOptions(orderId).catch(() => null);
  if (!options?.is_open) return null;
  return {
    pregunta: RETURN_QUESTION,
    por_renglon: options.lines
      .filter((line) => line.available > 0)
      .map((line) => ({
        order_item_id: line.order_item_id,
        por_decidir: line.available,
        se_puede_reponer_o_asumir: line.is_delivered ? line.decidable : 0,
        pueden_volver_a_la_tienda: line.returnable,
        ...(line.returnable > 0 && line.returnable < line.available && {
          aviso: `${units(line.available - line.returnable)} ya en la tienda y ${line.returnable} por volver. Pregunta si lo que falta va a volver. Si vuelve, al devolver el dinero haz dos devoluciones: primero ${line.returnable} con lo que pase con el producto y después las demás con no_return. Usa no_return para todas juntas solo si la persona dice que lo que falta no va a volver.`,
        }),
        ...(line.held !== line.returnable && { pueden_volver_sin_devolver_dinero: line.held }),
        ...(line.replaceable !== null && { existencias_para_reponer: line.replaceable }),
        ...(line.is_serialized && {
          seriales_del_cliente: line.sold_serials,
          seriales_para_entregar: line.available_serials.slice(0, 20),
        }),
      })),
  };
}

interface Plan {
  order: any;
  action: Action;
  dto?: CreateReturnDecisionDto;
  lines: ReturnLineOptions[];
  pending?: { id: number; quantity: number; order_item_id: number; name: string };
}

const units = (count: number) => `${count} ${count === 1 ? 'unidad' : 'unidades'}`;
const actionOf = (value: unknown): Action | undefined => ACTIONS.find((action) => action === value);

const serialNames = (ids: number[] | undefined, known: Array<{ id: number; serial_number: string }>) =>
  (ids ?? []).map((id) => known.find((serial) => serial.id === id)?.serial_number ?? `#${id}`);

export function createReturnDecisionTool(deps: {
  ordersService: OrdersService;
  returnDecisionService?: ReturnDecisionService;
}): RegisteredTool {
  /** Relee el pedido y dice por qué no se puede, si no se puede. */
  async function plan(args: Record<string, any>): Promise<Plan | { error: string }> {
    const returns = deps.returnDecisionService;
    const orderId = Number(args.order_id);
    if (!returns || !Number.isInteger(orderId) || orderId < 1) {
      return { error: `order_id inválido: "${args.order_id}". Usa find_order para obtener uno válido.` };
    }
    const action = actionOf(args.action);
    if (!action) return { error: `action debe ser ${ACTIONS.join(', ')}.` };
    const [order, options] = await Promise.all([
      deps.ordersService.findOne(orderId) as Promise<any>,
      returns.getOptions(orderId),
    ]);

    if (action !== 'decide') {
      const row = (await returns.list(orderId)).find(
        (item) => item.id === Number(args.decision_id) && item.replacement_status === 'pending',
      );
      if (!row) return { error: 'Ese decision_id no tiene una reposición pendiente en este pedido.' };
      const name = row.order_items.product_name;
      const line = options.lines.find((item) => item.order_item_id === row.order_item_id);
      if (action === 'deliver' && line) {
        const problem = goodsProblem(name, line, row.quantity, args.replacement_serial_ids);
        if (problem) return { error: problem };
      }
      return {
        order, action, lines: options.lines,
        pending: { id: row.id, quantity: row.quantity, order_item_id: row.order_item_id, name },
      };
    }

    const items: any[] = Array.isArray(args.items) ? args.items : [];
    if (items.some((item) => !DECISIONS.includes(item?.decision))) {
      return {
        error: `Falta que la persona elija la decisión de cada producto. ${RETURN_QUESTION} Devolver el dinero y el saldo a favor se hacen con refund_order.`,
      };
    }
    const dto = plainToInstance(CreateReturnDecisionDto, {
      request_key: `vex-${randomUUID()}`,
      reason: args.reason,
      lines: items,
    });
    const problems = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).flatMap(
      function texts(entry): string[] {
        return [...Object.values(entry.constraints ?? {}), ...(entry.children ?? []).flatMap(texts)];
      },
    );
    if (problems.length) return { error: `Revisa los datos: ${[...new Set(problems)].join('; ')}` };

    for (const item of dto.lines) {
      const line = options.lines.find((row) => row.order_item_id === item.order_item_id);
      const name = nameOf(order, item.order_item_id);
      if (!line) return { error: `El renglón ${item.order_item_id} no está en este pedido. Usa los ids de get_order.` };
      if (!line.is_delivered) return { error: `«${name}» todavía no se ha entregado: solo se puede devolver su dinero.` };
      if (item.quantity > line.decidable) return { error: `De «${name}» quedan ${units(line.decidable)} por decidir.` };
      if (item.inventory_action !== 'no_return' && item.quantity > line.held) {
        if (line.held > 0) {
          const rest = item.decision === 'replace'
            ? `Hazlo en dos devoluciones: primero repón ${units(item.quantity - line.held)} con no_return y después ${units(line.held)} con ${item.inventory_action}.`
            : `Registra solo ${units(line.held)}: las demás no lo necesitan.`;
          return { error: `Parte de «${name}» ya está en la tienda: solo pueden volver ${units(line.held)}. ${rest}` };
        }
        return { error: `De «${name}» solo pueden volver ${units(line.held)} a la tienda. Pregúntale si el producto no volvió (no_return).` };
      }
      if ((item.returned_serial_ids ?? []).some((id) => !line.sold_serials.some((serial) => serial.id === id))) {
        const has = line.sold_serials.map((serial) => `${serial.id}: ${serial.serial_number}`).join(', ');
        return { error: `Esos seriales de «${name}» no los tiene el cliente. Tiene: ${has}.` };
      }
      // Reponer lo que ya está en la tienda no le quita ningún serial al cliente.
      const in_store =
        item.decision === 'replace' && item.inventory_action === 'no_return'
          ? line.decidable - line.held
          : 0;
      const own = line.serials_per_unit * Math.max(0, item.quantity - in_store);
      if (line.is_serialized && own === 0 && item.returned_serial_ids?.length) {
        return { error: `Lo que se repone de «${name}» ya está en la tienda: no lleva returned_serial_ids.` };
      }
      if (
        (item.decision === 'replace' || item.inventory_action !== 'no_return') &&
        own > 0 &&
        line.sold_serials.length > own &&
        (item.returned_serial_ids ?? []).length !== own
      ) {
        const has = line.sold_serials.map((serial) => `${serial.id}: ${serial.serial_number}`).join(', ');
        return { error: `«${name}» lleva serial: pregúntale cuáles ${own} son de esta devolución y pásalos en returned_serial_ids. El cliente tiene: ${has}.` };
      }
      if (item.decision === 'replace' && !item.replace_later) {
        // Lo que vuelve a la venta cuenta como existencia, igual que en la pantalla.
        const back = item.inventory_action === 'restock' && !line.is_serialized ? item.quantity : 0;
        const problem = goodsProblem(name, line, item.quantity, item.replacement_serial_ids, back);
        if (problem) return { error: problem };
      }
    }
    return { order, action, dto, lines: options.lines };
  }

  const nameOf = (order: any, id: number): string =>
    (order?.order_items ?? []).find((item: any) => item.id === id)?.product_name ?? `renglón ${id}`;

  function goodsProblem(
    name: string,
    line: ReturnLineOptions,
    quantity: number,
    serial_ids: number[] | undefined,
    back = 0,
  ): string | null {
    if (line.replaceable !== null && quantity > line.replaceable + back) {
      return `No hay existencias para reponer «${name}» (hay ${line.replaceable}). Pregúntale si prefiere otra opción o reponerlo cuando llegue (replace_later).`;
    }
    const needed = line.serials_per_unit * quantity;
    const known = new Set(line.available_serials.map((serial) => serial.id));
    const chosen = [...new Set(serial_ids ?? [])].filter((id) => known.has(id));
    if (line.is_serialized && (chosen.length !== needed || chosen.length !== (serial_ids ?? []).length)) {
      const free = line.available_serials.slice(0, 20).map((serial) => `${serial.id}: ${serial.serial_number}`);
      return `«${name}» lleva serial: pregúntale cuáles ${needed} se entregan y pásalos en replacement_serial_ids. Disponibles: ${free.join(', ')}.`;
    }
    return null;
  }

  return {
    name: 'resolve_return',
    version: '1',
    domain: 'orders',
    description:
      'Registra una devolución sin devolver dinero: reponer el producto sin cobro o dejar que el cliente lo asuma. Úsala para «cámbiale el vaso roto por uno nuevo», «el cliente asume ese daño» o «ya llegó, entrégale la reposición». No la uses para devolver dinero ni dejar saldo a favor (refund_order). Requiere que la persona haya elegido la decisión y qué pasa con el producto: pregúntaselo siempre, con los datos de preview_refund; el motivo no decide. No cambia la venta, los pagos ni los impuestos; reponer saca inventario y ese costo lo asume la tienda. Devuelve lo que quedó registrado. Ejemplo: order_id 88, action "decide", items con order_item_id 900, quantity 1, decision "replace" e inventory_action "write_off", reason "Llegó roto".',
    parameters: {
      type: 'object',
      properties: {
        order_id: {
          type: 'number',
          description: 'Identificador interno de la orden. Obténlo con find_order.',
        },
        action: {
          type: 'string',
          enum: ACTIONS,
          description:
            'decide: registra lo que eligió la persona. deliver: entrega una reposición pendiente. cancel: esa reposición ya no se hace.',
        },
        items: {
          type: 'array',
          description: 'Solo con decide. Un renglón por producto devuelto.',
          items: {
            type: 'object',
            properties: {
              order_item_id: { type: 'number', description: 'Id del renglón (ver get_order).' },
              quantity: { type: 'number' },
              decision: {
                type: 'string',
                enum: DECISIONS,
                description:
                  'La que eligió la persona: replace (se entrega otro sin cobro, lo asume la tienda) o customer_assumes (no se devuelve ni se repone nada).',
              },
              inventory_action: {
                type: 'string',
                enum: RETURN_PRODUCT_ACTIONS,
                description:
                  'También la elige la persona: restock (vuelve a la venta), write_off (dañado) o no_return (no volvió).',
              },
              replace_later: {
                type: 'boolean',
                description: 'true si la persona prefiere reponerlo cuando haya existencias.',
              },
              returned_serial_ids: {
                type: 'array',
                items: { type: 'number' },
                description:
                  'Seriales de esta devolución, por id: los que volvieron o los que se reponen.',
              },
              replacement_serial_ids: {
                type: 'array',
                items: { type: 'number' },
                description: 'Seriales que se entregan, por id.',
              },
            },
            required: ['order_item_id', 'quantity', 'decision', 'inventory_action'],
          },
        },
        reason: { type: 'string', description: 'Motivo de la devolución. Obligatorio con decide.' },
        decision_id: {
          type: 'number',
          description: 'Reposición pendiente. Obligatorio con deliver y cancel.',
        },
        replacement_serial_ids: {
          type: 'array',
          items: { type: 'number' },
          description: 'Solo con deliver: seriales que se entregan, por id.',
        },
      },
      required: ['order_id', 'action'],
    },
    requiredPermissions: ['store:orders:order_flow:create'],
    requiresConfirmation: true,
    irreversible: true,
    preview: async (args, context): Promise<ToolPreview> => {
      const refuse = (message: string): ToolPreview => ({
        status: 'error', target: 'Devolución sin devolver dinero', changes: [], message,
      });
      if (!context.store_id) return refuse('Sin tienda en contexto.');
      try {
        const found = await plan(args);
        if ('error' in found) return refuse(found.error);
        const target = `Devolución de la orden ${found.order.order_number} de ${customerName(found.order)}`;
        const free = (id: number) =>
          found.lines.find((line) => line.order_item_id === id);
        const delivered = (id: number, ids?: number[]) =>
          ids?.length ? ` (seriales ${serialNames(ids, free(id)?.available_serials ?? []).join(', ')})` : '';
        if (found.pending) {
          const { name, quantity, order_item_id } = found.pending;
          return {
            status: 'ok',
            target,
            changes: [
              {
                field: 'reposicion',
                label: name,
                from: `${units(quantity)} por reponer`,
                to:
                  found.action === 'deliver'
                    ? `${units(quantity)} se entregan sin cobro${delivered(order_item_id, args.replacement_serial_ids)}; el costo lo asume la tienda`
                    : 'ya no se repone; se puede volver a decidir',
              },
            ],
            domain: 'orders',
          };
        }
        const dto = found.dto!;
        const back = (id: number, ids?: number[]) =>
          ids?.length ? ` (seriales ${serialNames(ids, free(id)?.sold_serials ?? []).join(', ')})` : '';
        const replaces = dto.lines.some((line) => line.decision === 'replace');
        const assumes = dto.lines.some((line) => line.decision === 'customer_assumes');
        return {
          status: 'ok',
          target,
          changes: [
            ...dto.lines.map((line) => ({
              field: `producto_${line.order_item_id}`,
              label: nameOf(found.order, line.order_item_id),
              from: null,
              to: `${units(line.quantity)}: ${
                line.decision === 'customer_assumes'
                  ? 'lo asume el cliente'
                  : line.replace_later
                    ? 'queda por reponer'
                    : `se repone sin cobro${delivered(line.order_item_id, line.replacement_serial_ids)}`
              }; ${PRODUCT_LABEL[line.inventory_action]}${back(line.order_item_id, line.returned_serial_ids)}`,
            })),
            { field: 'dinero', label: 'Dinero', from: null, to: 'No sale dinero; el pedido y sus pagos quedan igual' },
            {
              field: 'quien_asume',
              label: 'Quién asume el gasto',
              from: null,
              to: [replaces && 'la tienda, lo que se repone', assumes && 'el cliente, lo demás']
                .filter(Boolean)
                .join('; ')
                .replace(/^el cliente, lo demás$/, 'el cliente'),
            },
            { field: 'motivo', label: 'Motivo', from: null, to: dto.reason },
          ],
          domain: 'orders',
        };
      } catch (error: unknown) {
        return refuse(`No se pudo revisar la devolución: ${describeToolError(error).message}`);
      }
    },
    handler: async (args, context: ToolExecutionContext) => {
      const refuse = (error: string, next_step: string, error_code?: string) =>
        JSON.stringify({ error, next_step, ...(error_code && { error_code }) });
      if (!context.store_id || !context.user_id) {
        return refuse('Sin tienda o usuario en contexto.', 'Inicia sesión en la tienda e intenta otra vez.');
      }
      const returns = deps.returnDecisionService;
      let is_sent = false;
      try {
        const found = await plan(args);
        if ('error' in found) {
          return refuse(found.error, 'Resuélvelo con la persona y vuelve a proponer la devolución.', 'INVALID_ARGS');
        }
        const orderId = Number(args.order_id);
        const user = { id: context.user_id };
        is_sent = true;
        const saved =
          found.action === 'decide'
            ? (await returns!.decide(orderId, found.dto!, user)).decisions
            : (found.action === 'deliver'
                ? await returns!.deliver(orderId, found.pending!.id, { replacement_serial_ids: args.replacement_serial_ids }, user)
                : await returns!.cancel(orderId, found.pending!.id, user)
              ).filter((row) => row.id === found.pending!.id);
        // El servicio responde releyendo lo que quedó guardado.
        return JSON.stringify({
          resumen: saved
            .map((row) => {
              const what =
                row.decision === 'customer_assumes'
                  ? 'lo asumió el cliente'
                  : row.replacement_status === 'delivered'
                    ? 'repuesto sin cobro'
                    : row.replacement_status === 'pending'
                      ? 'queda por reponer'
                      : 'ya no se repone';
              return `${row.quantity} × ${row.order_items.product_name}: ${what}`;
            })
            .join('. '),
          order_id: orderId,
          verificado: true,
          quedo: saved.map((row) => ({
            decision_id: row.id,
            producto: row.order_items.product_name,
            cantidad: row.quantity,
            decision: row.decision,
            producto_devuelto: row.inventory_action,
            reposicion: row.replacement_status,
          })),
          nota: 'No salió dinero y el pedido quedó igual.',
        });
      } catch (error: unknown) {
        const info = describeToolError(error);
        const { error_code } = toolFailure(error, 'orders');
        return refuse(
          `No se pudo registrar la devolución: ${info.message}`,
          toolNextStep(info.code) ??
            (is_sent
              ? 'Mira el historial del pedido con get_order_timeline antes de repetirla.'
              : 'Lee el pedido con get_order y vuelve a proponerla.'),
          error_code,
        );
      }
    },
  };
}
