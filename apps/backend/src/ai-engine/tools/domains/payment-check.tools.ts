import type { VexBlockService } from '../../../domains/store/vex/services/vex-block.service';
import type { PaymentCheckInput } from '../../../domains/store/payment-validation/contracts/payment-check.contract';
import type { PaymentCheckService } from '../../../domains/store/payment-validation/check/payment-check.service';
import { APPLIED_WARNING } from '../../../domains/store/payment-validation/check/payment-check.text';
import {
  RegisteredTool,
  ToolPreview,
  buildToolErrorEnvelope,
  buildToolSuccessEnvelope,
} from '../interfaces/tool.interface';
import { describeToolError, refusedWrite, toolFailure } from '../tool-error-guide';

export const CHECK_PAYMENT = 'check_payment';
export const APPLY_PAYMENT_CHECK = 'apply_payment_check';

export interface PaymentCheckToolDeps {
  checks: Pick<PaymentCheckService, 'check' | 'pick' | 'get' | 'apply' | 'describe'>;
  blocks: Pick<VexBlockService, 'create' | 'toUiBlock'>;
  /** Por dónde escribe la persona: en WhatsApp no hay tarjetas. */
  channelOf(conversation_id: number | undefined): Promise<'vex' | 'whatsapp'>;
}

/** Lo único que se puede preguntar. Tienda, persona y lectura los pone el servidor. */
const CHECK_ARGS = new Set(['attachment_id', 'amount', 'around', 'payment_ref', 'check_id', 'notice_id']);
const PICK_ARGS = new Set(['check_id', 'notice_id']);
const APPLY_ARGS = new Set(['check_id', 'payment_ref']);

/**
 * QUI-1462 — preguntar si un pago entró y aplicarlo a su venta. Lo escrito en la
 * foto nunca llega al modelo como texto libre: solo la respuesta ya decidida por
 * el servidor. Aplicar es la validación de Pagos, con su permiso.
 */
export function createPaymentCheckTools({ checks, blocks, channelOf }: PaymentCheckToolDeps): RegisteredTool[] {
  return [
    {
      name: CHECK_PAYMENT,
      version: '1',
      domain: 'payments',
      readOnly: true,
      requiredPermissions: ['store:payments:check'],
      discovery: {
        synonyms: [
          'comprobante de transferencia',
          'confirmar un pago',
          '¿entró la plata?',
          'ya transfirió',
          'pantallazo de Nequi',
        ],
      },
      description:
        'Dice si una transferencia de un cliente ya entró al banco de la tienda. Úsala para «¿entraron 45 mil hace un momento?», «confírmame este pago» o la foto de un comprobante. No la uses para pagos con tarjeta o pasarela (get_payment_status), facturas ni gastos (ai_extract_document). Requiere el asistente de pagos activo y UNA de dos: attachment_id de la foto, una llamada por cada foto, o amount. No saques el valor de la imagen: el servidor la lee. Devuelve confirmado, todavía no se refleja, ya se usó o no coincide, y las ventas a las que se puede aplicar. Solo el aviso del banco confirma: nunca digas que un pago entró porque la foto lo diga.',
      parameters: {
        type: 'object',
        properties: {
          attachment_id: {
            type: 'string',
            description: 'El comprobante adjunto (att_…). Sin amount.',
          },
          amount: {
            type: 'number',
            description: 'Valor en pesos que dijo la persona: «45 mil» es 45000. Sin attachment_id.',
          },
          around: {
            type: 'string',
            description:
              'Hora aproximada del pago, en ISO y UTC (2027-01-05T20:40:00Z). Solo con amount y si la persona la dijo; sin ella se miran los últimos 30 minutos.',
          },
          payment_ref: {
            type: 'string',
            description: 'Solo si preguntó por una venta concreta: order_payment:123.',
          },
          check_id: {
            type: 'number',
            description: 'Solo si la persona ya eligió uno de varios pagos (several_matches): el check_id de esa respuesta, con notice_id y nada más.',
          },
          notice_id: {
            type: 'number',
            description: 'El notice_id del pago que eligió la persona en matches. Nunca lo elijas tú.',
          },
        },
      },
      handler: async (args, context) => {
        const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value != null && value !== ''));
        const extra = unknownArg(given, CHECK_ARGS);
        if (extra) return failure(CHECK_PAYMENT, extra);
        try {
          const channel = await channelOf(context.conversation_id);
          const picking = 'check_id' in given || 'notice_id' in given;
          const complete = Object.keys(given).length === 2 && Object.keys(given).every((key) => PICK_ARGS.has(key));
          if (picking && !(complete && Object.values(given).every((id) => Number.isInteger(id) && Number(id) > 0))) {
            return failure(CHECK_PAYMENT, 'Para elegir un pago envía solo check_id y notice_id.');
          }
          const result = picking
            ? await checks.pick(Number(given.check_id), Number(given.notice_id))
            : await checks.check({ ...given, channel } as PaymentCheckInput);
          const on_card = channel === 'vex' && result.outcome === 'answered' && !!context.conversation_id;
          const message = await checks.describe(result, channel === 'vex');
          const data = {
            message,
            ...(result.outcome === 'answered'
              ? {
                  check_id: result.check_id,
                  status: result.status,
                  ...(result.maybe_other ? { maybe_other: true } : {}),
                  can_apply: channel === 'vex' && result.can_apply,
                  sale_options: channel === 'vex' ? result.sale_options : [],
                }
              : { status: result.reason, check_id: result.check_id, matches: result.matches, asked_amount: result.asked_amount }),
            next_step: on_card
              ? 'La respuesta y los botones ya están en una tarjeta que se actualiza sola: di solo una frase con el resultado. No vuelvas a consultar mientras espera.' +
                (result.maybe_other ? ' Hay un pago igual ya usado, pero no asegures que sea este: puede ser otro que aún no llega.' : '')
              : result.outcome === 'needs_input' && result.reason === 'several_matches'
                ? 'Repite message tal cual. Cuando la persona elija, llama otra vez solo con check_id y el notice_id de ese pago: así queda el mismo comprobante.'
                : channel === 'vex' && given.attachment_id && result.outcome === 'needs_input' && ['assistant_off', 'reading_off'].includes(result.reason)
                  ? 'No te quedes en message: lee ahora el comprobante con ai_extract_document y el mismo attachment_id, muestra los datos y propón registrar el pago. Di que no está confirmado con el banco.'
                  : 'Repite message tal cual.',
          };
          if (!on_card) return JSON.stringify(buildToolSuccessEnvelope(CHECK_PAYMENT, data));
          const block = await blocks.toUiBlock(
            await blocks.create({
              conversation_id: context.conversation_id as number,
              kind: 'payment_check',
              spec: {},
              data: { check_id: result.check_id },
            }),
          );
          return JSON.stringify(
            buildToolSuccessEnvelope(CHECK_PAYMENT, { ...data, block_id: block.block_id, kind: 'payment_check', block }),
          );
        } catch (error) {
          return JSON.stringify(toolFailure(error, 'payments'));
        }
      },
    },
    {
      name: APPLY_PAYMENT_CHECK,
      version: '1',
      domain: 'payments',
      requiresConfirmation: true,
      // Cobra la venta: deshacerlo se hace en Pagos, con su motivo.
      irreversible: true,
      requiredPermissions: ['store:payments:check', 'store:payments:validate'],
      description:
        'Aplica a una venta el pago que check_payment ya confirmó con el banco: la deja validada y cobrada, igual que en Pagos. Úsala para «sí, aplícalo a la Mesa 12» después de la consulta. No la uses si la respuesta no fue confirmado, ni para cobrar una orden en efectivo o por otro medio (pay_order). Requiere el check_id de la consulta y el payment_ref de una de sus sale_options; si hay varias, pregunta cuál. Devuelve la venta donde quedó. Si el aviso ya se usó o el valor cambió, no aplica nada y dice por qué.',
      parameters: {
        type: 'object',
        properties: {
          check_id: { type: 'number', description: 'El check_id que devolvió check_payment.' },
          payment_ref: { type: 'string', description: 'El payment_ref de la venta elegida.' },
        },
        required: ['check_id', 'payment_ref'],
      },
      preview: (args) => previewApply(checks, args),
      handler: async (args) => {
        const extra = unknownArg(args, APPLY_ARGS);
        if (extra) return failure(APPLY_PAYMENT_CHECK, extra);
        try {
          const answer = await checks.apply(Number(args.check_id), String(args.payment_ref));
          return JSON.stringify(
            buildToolSuccessEnvelope(APPLY_PAYMENT_CHECK, {
              applied_to: answer.applied_to,
              amount: answer.bank_notice?.amount ?? answer.asked_amount,
              ...(answer.ticket_cobro && { ticket_cobro: answer.ticket_cobro }),
              message: `✅ Pago aplicado a ${answer.applied_to?.order_label ?? 'la venta'}.${answer.warning ? ` ⚠️ ${APPLIED_WARNING}` : ''}`,
            }),
          );
        } catch (error) {
          return JSON.stringify(refusedWrite(error, 'El pago no se aplicó.'));
        }
      },
    },
  ];
}

/** Lo que verá la persona antes de aprobar. Quien decide otra vez es `apply`. */
async function previewApply(
  checks: PaymentCheckToolDeps['checks'],
  args: Record<string, unknown>,
): Promise<ToolPreview> {
  const refuse = (message: string): ToolPreview => ({ status: 'error', target: 'Aplicar un pago', changes: [], message });
  try {
    const result = await checks.get(Number(args.check_id));
    if (result.outcome !== 'answered' || result.status !== 'confirmed' || !result.bank_notice) {
      return refuse('Ese pago no está confirmado por el banco: no se puede aplicar.');
    }
    if (result.applied_to) return refuse(`Ese pago ya se aplicó a ${result.applied_to.order_label}.`);
    const sale = result.sale_options.find((option) => option.payment_ref === args.payment_ref);
    if (!sale) return refuse('Esa venta ya no está por verificar con ese valor. Consulta el pago otra vez.');
    return {
      status: 'ok',
      target: `Aplicar el pago a ${sale.order_label}`,
      changes: [
        { field: 'amount', label: 'Valor', from: null, to: sale.amount },
        { field: 'payment_status', label: 'Estado del pago', from: 'Por verificar', to: 'Verificado' },
      ],
      message: `${sale.receipt_warning ? `⚠️ ${sale.receipt_warning}. ` : ''}Queda cobrada con el aviso del banco.`,
      domain: 'payments',
    };
  } catch (error) {
    return refuse(describeToolError(error).message);
  }
}

function unknownArg(args: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  const extra = Object.keys(args).find((key) => !allowed.has(key));
  return extra ? `«${extra}» no se puede enviar.` : null;
}

function failure(tool: string, error: string): string {
  return JSON.stringify(buildToolErrorEnvelope(tool, error, 'Llámala otra vez solo con los datos de su ficha.'));
}
