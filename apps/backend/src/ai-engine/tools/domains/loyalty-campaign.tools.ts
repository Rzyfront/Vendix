import { formatMoney } from '../../../domains/store/documents/templates/template-tokens';
import type { CampaignEstimate, CrmCampaignsService } from '../../../domains/store/customers/crm/campaigns/crm-campaigns.service';
import { CreateCrmCampaignDto } from '../../../domains/store/customers/crm/campaigns/dto/crm-campaigns.dto';
import type { CrmSegmentsService } from '../../../domains/store/customers/crm/segments/crm-segments.service';
import { LOYALTY_BENEFIT_KINDS, type LoyaltyBenefitKind } from '../../../messaging/queue/loyalty-card-channel.registry';
import type { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { CRM_PERMISSIONS, CRM_TOOL_DOMAIN, parseIdList, requireStoreId } from './crm-tools.shared';
import {
  concealPreview,
  LOYALTY_TOOL_DOMAIN,
  loyaltyAnswer,
  loyaltyPreviewError,
  loyaltyPreviewFailure,
  loyaltyRefusal,
  loyaltyWriteFailure,
} from './loyalty-tools.shared';
import { readBack } from './read-back';
import { cleanString, toPositiveInt, toValidatedDto } from './tool-write-helpers';

export interface LoyaltyCampaignToolDeps {
  crmCampaignsService: CrmCampaignsService;
  crmSegmentsService: CrmSegmentsService;
}

const TARGET = 'Campaña por la tarjeta';
const MAX_SEGMENTS = 10;
const MAX_MESSAGE = 160;
const SCREEN = 'Clientes › Campañas';
const BENEFIT: Record<LoyaltyBenefitKind, string> = {
  double_stamp: 'Doble sello',
  early_reward: 'Premio adelantado',
  coupon: 'Cupón',
};
/** Sin la zona horaria no se sabe a qué hora termina en la tienda. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** «domingo, 3 de enero de 2027, 11:59 p. m.», con el reloj de la tienda. */
const localMoment = (instant: string, timeZone: string): string =>
  new Intl.DateTimeFormat('es-CO', { dateStyle: 'full', timeStyle: 'short', timeZone }).format(new Date(instant));

function parse(args: Record<string, any>): { ok: true; dto: CreateCrmCampaignDto } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  const segments = parseIdList(args.segment_ids, MAX_SEGMENTS, 'segmentos');
  if (!segments.ok) return fail(segments.message);
  if (!segments.ids.length) return fail('Falta a quién va dirigida. Los segmentos se ven con list_crm_segments.');
  const kind = args.benefit as LoyaltyBenefitKind;
  if (!LOYALTY_BENEFIT_KINDS.includes(kind)) {
    return fail('Falta qué recibe la tarjeta: doble sello, premio adelantado o cupón.');
  }
  const ends_at = cleanString(args.double_stamp_until);
  if (kind === 'double_stamp' && (!ends_at || !INSTANT.test(ends_at))) {
    return fail('Pregunta hasta qué día y hora dura el doble sello y escríbelo en ISO 8601 con el desfase horario de la tienda.');
  }
  const coupon_id = toPositiveInt(args.coupon_id);
  if (kind === 'coupon' && !coupon_id) return fail('Falta el cupón. Búscalo con list_coupons.');
  const body = cleanString(args.message);
  if (!body) return fail('Falta el mensaje que verá la persona en su tarjeta.');
  if (body.length > MAX_MESSAGE) return fail(`El mensaje de la tarjeta puede tener hasta ${MAX_MESSAGE} caracteres.`);
  const name = cleanString(args.name);
  if (!name || name.length > 120) return fail('Escribe un nombre para la campaña, de hasta 120 letras.');
  const checked = toValidatedDto(CreateCrmCampaignDto, {
    name,
    segment_ids: segments.ids,
    channel: 'loyalty_card',
    body,
    loyalty_benefit: {
      kind,
      ...(kind === 'double_stamp' && { ends_at }),
      ...(kind === 'coupon' && { coupon_id }),
    },
  });
  return checked.ok ? checked : fail(checked.message);
}

function prizeCostText(cost: CampaignEstimate['prize_cost']): string {
  if (!cost || cost.amount == null) return 'Sin datos para calcularlo';
  return `Hasta ${formatMoney(cost.amount, cost.currency)} en premios${
    cost.basis === 'price' ? ', según el precio de venta porque falta el costo del producto' : ''
  }`;
}

/** QUI-1492 — la campaña que llega por la tarjeta. Vive en el CRM, dueño de las campañas. */
export function createLoyaltyCampaignTools(deps: LoyaltyCampaignToolDeps): RegisteredTool[] {
  const { crmCampaignsService, crmSegmentsService } = deps;

  const prepare: RegisteredTool = {
    name: 'prepare_loyalty_campaign',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Prepara en borrador una campaña que llega por la tarjeta de sellos y regala doble sello, el premio adelantado o un cupón; no envía nada. Úsala para «dales doble sello este fin de semana a los que no han vuelto». No la uses para WhatsApp, SMS o correo (create_crm_campaign_draft) ni para enviarla: la persona la revisa y la envía en Clientes › Campañas. Requiere segment_ids (list_crm_segments), el beneficio y el mensaje. Devuelve el borrador, a cuántas tarjetas llegaría y cuánto pueden costar los premios.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Nombre interno de la campaña (máx. 120).' },
        segment_ids: {
          type: 'array',
          items: { type: 'number' },
          description: `Segmentos de clientes (máx. ${MAX_SEGMENTS}).`,
        },
        benefit: {
          type: 'string',
          enum: [...LOYALTY_BENEFIT_KINDS],
          description: 'double_stamp doble sello, early_reward premio adelantado, coupon cupón.',
        },
        double_stamp_until: {
          type: 'string',
          description: 'Hasta cuándo dura el doble sello (máx. 7 días), en ISO 8601 con hora y el desfase horario de la tienda.',
        },
        coupon_id: { type: 'number', description: 'Cupón que se regala (list_coupons).' },
        message: { type: 'string', description: `Mensaje en la tarjeta (máx. ${MAX_MESSAGE}), sin enlaces ni llaves.` },
      },
      required: ['name', 'segment_ids', 'benefit', 'message'],
    },
    requiredPermissions: [CRM_PERMISSIONS.CAMPAIGNS_SEND],
    requiresConfirmation: true,
    discovery: {
      synonyms: ['campaña por la tarjeta', 'doble sello', 'premio adelantado', 'cupón en la tarjeta de fidelidad'],
    },
    preview: async (args, context): Promise<ToolPreview> => {
      const target = cleanString(args.name) ?? TARGET;
      const store = requireStoreId(context);
      if (!store.ok) return loyaltyPreviewError(target, store.message);
      const checked = parse(args);
      if (!checked.ok) return loyaltyPreviewError(target, checked.message);
      const { dto } = checked;
      try {
        const segments: string[] = [];
        for (const id of dto.segment_ids ?? []) segments.push((await crmSegmentsService.get(id)).name);
        const estimate = await crmCampaignsService.estimate(dto);
        const { kind, ends_at } = dto.loyalty_benefit!;
        const until = ends_at && localMoment(ends_at, await crmCampaignsService.timezone());
        const warnings = [
          estimate.notices_off && 'La tienda apagó los avisos por la tarjeta: así no le llega a nadie.',
          !estimate.notices_off && estimate.recipients === 0 && 'Ninguna persona de esos segmentos la recibiría.',
          estimate.exceeds_max_recipients && `Supera el máximo de ${estimate.max_recipients} personas por campaña.`,
          estimate.prize_cost?.uses_left != null &&
            `Al cupón le quedan ${estimate.prize_cost.uses_left} usos: no alcanza para todas.`,
        ].filter(Boolean);
        const row = (field: string, label: string, to: unknown) => ({ field, label, from: null, to });
        return concealPreview({
          status: warnings.length ? ('warning' as const) : ('ok' as const),
          target: dto.name,
          label: `Preparar la campaña «${dto.name}»`,
          changes: [
            row('segments', segments.length > 1 ? 'Segmentos' : 'Segmento', segments.join(', ')),
            row('benefit', 'Qué recibe la tarjeta', BENEFIT[kind]),
            ...(until ? [row('double_stamp_until', 'El doble sello dura hasta', until)] : []),
            row('message', 'Mensaje', dto.body),
            row('recipients', 'Personas que la recibirían', estimate.recipients),
            row('prize_cost', 'Costo estimado', prizeCostText(estimate.prize_cost)),
          ],
          message: [`Queda en borrador: no se envía nada hasta que la envíes en ${SCREEN}.`, ...warnings].join(' '),
          domain: CRM_TOOL_DOMAIN,
        });
      } catch (error) {
        return loyaltyPreviewFailure(target, error);
      }
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return loyaltyRefusal(store.message);
      const checked = parse(args);
      if (!checked.ok) return loyaltyRefusal(checked.message);
      try {
        const created = await crmCampaignsService.create(checked.dto);
        return loyaltyAnswer({
          summary: `Borrador «${created.name}» guardado. No se ha enviado nada.`,
          data: {
            campaign_id: created.id,
            recipients: created.estimate.recipients,
            prize_cost: created.estimate.prize_cost ?? null,
          },
          ...(await readBack(
            () => crmCampaignsService.get(created.id),
            (saved) => ({ campaign_id: saved.id, nombre: saved.name, estado: saved.status, mensaje: saved.body }),
            'list_crm_campaigns',
          )),
          next_step: `Dile a la persona que la revise y la envíe en ${SCREEN}. Desde aquí no se envía.`,
        });
      } catch (error) {
        return loyaltyWriteFailure(error);
      }
    },
  };

  return [prepare];
}
