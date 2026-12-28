import type { PaymentInsightsService } from '../../../domains/store/payment-validation/insights/payment-insights.service';
import type {
  BlockedItem,
  BlockedReason,
} from '../../../domains/store/payment-validation/insights/payment-insights.types';
import { findColombianBank } from '../../../common/banks/colombian-banks';
import { localDateString, localTimeString } from '../../../common/utils/store-timezone.util';
import { RegisteredTool } from '../interfaces/tool.interface';
import { toolFailure } from '../tool-error-guide';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MAX_ROWS = 15;

/** «Frenado» y nunca «fraude»: solo una persona puede decir que lo es. */
const REASONS: Record<BlockedReason, string> = {
  already_used: 'el comprobante ya se había usado',
  no_bank_notice: 'el banco nunca avisó que llegó',
  amount_mismatch: 'el banco dice otro valor',
  edit_signals: 'la imagen tiene señales de edición',
};

/** Una venta de mostrador por transferencia nace cobrada, sin pasar por Pagos. */
const CONFIRMED_ONLY =
  'Estas cifras solo cuentan las transferencias confirmadas con el banco o a mano en Pagos. No incluyen las cobradas en caja sin confirmar: dilo siempre al responder cuánto entró, sobre todo si da cero.';

const describe = (item: BlockedItem, tz: string) => ({
  cuando: `${localDateString(new Date(item.at), tz)} ${localTimeString(new Date(item.at), tz).slice(0, 5)}`,
  valor: item.amount,
  motivo: [item.reason, ...item.also].map((reason) => REASONS[reason]).join('; '),
  venta: item.sale?.label ?? null,
  ya_usado_en: item.used_in?.label ?? null,
  valor_segun_banco: item.notice_amount,
  sede: item.store_name,
  caja: item.register,
});

/** QUI-1463: el panel «Plata protegida» contado por Vex. Solo lee. */
export function createPaymentInsightsTools(deps: {
  insights: Pick<PaymentInsightsService, 'overview' | 'items'>;
}): RegisteredTool[] {
  const { insights } = deps;
  return [
    {
      name: 'get_protected_payments',
      domain: 'payments',
      readOnly: true,
      description:
        'Cuenta las transferencias confirmadas y los pagos frenados de un periodo. Úsala para «¿cuánto entró hoy por Nequi?» o «¿qué pagos se frenaron esta semana?». No la uses para un pago puntual (get_payment_status) ni para las ventas totales (get_sales_report). No tiene requisitos. Solo cuenta lo confirmado con el banco o a mano, no lo cobrado en caja sin confirmar. Devuelve total y cantidad confirmada, por banco, frenados con su motivo y por revisar. Di «frenado», nunca «fraude».',
      parameters: {
        type: 'object',
        properties: {
          date_from: { type: 'string', description: 'Primer día, YYYY-MM-DD. Sin fecha: el mes en curso.' },
          date_to: { type: 'string', description: 'Último día, YYYY-MM-DD. Sin fecha: hoy.' },
          bank: { type: 'string', description: 'Banco o billetera: «Nequi», «Bancolombia».' },
          all_stores: { type: 'boolean', description: 'Suma las sedes que la persona puede ver. Por defecto, solo esta.' },
        },
        required: [],
      },
      requiredPermissions: ['store:payments:view'],
      discovery: { synonyms: ['plata protegida', 'pagos frenados', 'transferencias confirmadas'] },
      handler: async (args, context) => {
        if (!context.store_id) return JSON.stringify({ error: 'No hay una tienda seleccionada.' });
        const days = { date_from: args.date_from as string | undefined, date_to: args.date_to as string | undefined };
        if ([days.date_from, days.date_to].some((day) => day && !DAY.test(day)))
          return JSON.stringify({
            error: 'La fecha no es válida.',
            next_step: 'Escribe las fechas como YYYY-MM-DD.',
          });
        if (days.date_from && days.date_to && days.date_from > days.date_to)
          return JSON.stringify({
            error: 'El primer día va después del último.',
            next_step: 'Cambia el orden de las fechas.',
          });
        const query = {
          ...(days.date_from ? { date_from: days.date_from } : {}),
          ...(days.date_to ? { date_to: days.date_to } : {}),
          ...(args.all_stores === true ? {} : { store_ids: [context.store_id] }),
        };
        try {
          const summary = await insights.overview(query);
          const bankText = String(args.bank ?? '').trim();
          const bankKey = bankText ? (findColombianBank(bankText)?.code ?? bankText.toLowerCase()) : null;
          const bank = bankKey ? summary.banks.find((row) => row.key === bankKey) : undefined;
          const blocked = summary.blocked.count
            ? await insights.items({ ...query, kind: 'blocked', limit: MAX_ROWS })
            : null;
          return JSON.stringify({
            sedes: summary.stores
              .filter((store) => summary.selected_store_ids.includes(store.id))
              .map((store) => store.name),
            confirmado: {
              valor: summary.confirmed.amount,
              pagos: summary.confirmed.count,
              pagos_con_devolucion: summary.confirmed.refunded_count,
            },
            alcance: CONFIRMED_ONLY,
            ...(bankKey
              ? { banco_pedido: { banco: bank?.name ?? bankText, valor: bank?.amount ?? 0, pagos: bank?.count ?? 0 } }
              : {}),
            por_banco: summary.banks.map((row) => ({ banco: row.name, valor: row.amount, pagos: row.count })),
            frenado: {
              valor: summary.blocked.amount,
              intentos: summary.blocked.count,
              nota: 'Un mismo pago puede tener más de un motivo: los motivos no se suman.',
              por_motivo: summary.reasons
                .filter((row) => row.count)
                .map((row) => ({ motivo: REASONS[row.reason], valor: row.amount, intentos: row.count })),
            },
            ...(blocked && blocked.total > blocked.data.length
              ? { lista_parcial: `Se muestran los ${blocked.data.length} más recientes de ${blocked.total}: dilo al responder.` }
              : {}),
            pagos_frenados: (blocked?.data ?? []).map((item) => describe(item as BlockedItem, summary.timezone)),
            por_revisar_ahora: { valor: summary.pending.amount, pagos: summary.pending.count },
            segundos_en_confirmar: summary.confirm_time.average_seconds,
            donde_verlo: '/admin/payments/protected',
          });
        } catch (error) {
          return JSON.stringify(toolFailure(error, 'payments'));
        }
      },
    },
  ];
}
