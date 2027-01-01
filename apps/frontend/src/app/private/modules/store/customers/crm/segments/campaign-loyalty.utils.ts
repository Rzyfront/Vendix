import {
  CampaignContentInput,
  CampaignCoupon,
  CampaignLoyaltyBenefit,
  CrmCampaign,
  CrmSegment,
  LoyaltyBenefitKind,
} from '../shared/crm-segments.interface';
import { formatDateTime, fromLocalInput, toLocalInput } from '../shared/crm.utils';
import type { SegmentPreset } from './segment-conditions.utils';

/** Loyalty card channel of the campaign wizard (QUI-1492). */

/** The API accepts no more (`CARD_MESSAGE_MAX`). */
export const CARD_MESSAGE_MAX = 160;
const DOUBLE_STAMP_MAX_DAYS = 7;
const DAY_MS = 86_400_000;
/** Same rule as the API: the card never carries links. */
const LINK =
  /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|co|net|org|io|app|me|ly|link|store|shop|site)\b/i;

export const LOYALTY_BENEFITS: ReadonlyArray<{ kind: LoyaltyBenefitKind; label: string; hint: string }> = [
  { kind: 'double_stamp', label: 'Doble sello', hint: 'Cada compra que gana un sello suma dos.' },
  {
    kind: 'early_reward',
    label: 'Premio adelantado',
    hint: 'Reciben el premio ya, y su tarjeta vuelve a 0 sellos.',
  },
  { kind: 'coupon', label: 'Cupón en la tarjeta', hint: 'Un cupón que ya creaste, con sus mismos límites.' },
];

export function benefitLabel(kind: LoyaltyBenefitKind): string {
  return LOYALTY_BENEFITS.find((option) => option.kind === kind)?.label ?? kind;
}

/** The usual audiences of the card: one touch chooses, and creates if needed, its segment. */
export const LOYALTY_AUDIENCES: ReadonlyArray<{ label: string } & SegmentPreset> = [
  {
    label: 'Les falta 1 sello',
    name: 'Tarjeta: les falta 1 sello',
    filter: { op: 'and', rules: [{ field: 'loyalty.missing', cmp: 'lte', value: 1 }] },
  },
  {
    label: 'Premio sin reclamar',
    name: 'Tarjeta: premio sin reclamar',
    filter: { op: 'and', rules: [{ field: 'loyalty.reward', cmp: 'exists', value: true }] },
  },
  {
    label: 'Más de 30 días sin venir',
    name: 'Tarjeta: más de 30 días sin venir',
    filter: { op: 'and', rules: [{ field: 'loyalty.last_visit_days', cmp: 'older_than_days', value: 30 }] },
  },
  {
    label: 'Todos',
    name: 'Tarjeta: todos los que la tienen',
    filter: { op: 'and', rules: [{ field: 'loyalty.has_card', cmp: 'exists', value: true }] },
  },
];

/** The saved segment that already asks exactly this, if there is one. */
export function segmentOfPreset(
  segments: readonly CrmSegment[],
  preset: SegmentPreset,
): CrmSegment | undefined {
  const [wanted] = preset.filter.rules;
  return segments.find((segment) => {
    const rules = segment.is_dynamic ? segment.filter?.rules : null;
    const rule = rules?.length === 1 ? rules[0] : null;
    return (
      !!rule &&
      'field' in rule &&
      'field' in wanted &&
      rule.field === wanted.field &&
      rule.cmp === wanted.cmp &&
      rule.value === wanted.value
    );
  });
}

export interface LoyaltyDraft {
  kind: LoyaltyBenefitKind;
  /** `datetime-local`; `null` while the suggested one is used. */
  ends: string | null;
  coupon_id: number | null;
  /** `null` while the suggested one is used. */
  message: string | null;
}

export const NEW_LOYALTY_DRAFT: LoyaltyDraft = {
  kind: 'double_stamp',
  ends: null,
  coupon_id: null,
  message: null,
};

/** When and how it goes out: what the suggestions depend on. */
export interface LoyaltySendContext {
  /** Date chosen (ISO); `null` = when confirmed. */
  sendAt: string | null;
  /** Saved to be sent on other days: its message must not name a date. */
  prepared: boolean;
  coupons: readonly CampaignCoupon[];
}

const startOf = (sendAt: string | null) => (sendAt ? new Date(sendAt) : new Date());

/** The end typed or, without one, 9 p. m. of that day; late at night, of the next one. */
export function benefitEnds(draft: LoyaltyDraft, sendAt: string | null): string {
  if (draft.ends !== null) return draft.ends;
  const end = startOf(sendAt);
  if (end.getHours() >= 20) end.setDate(end.getDate() + 1);
  end.setHours(21, 0, 0, 0);
  return toLocalInput(end.toISOString());
}

export function suggestedMessage(draft: LoyaltyDraft, context: LoyaltySendContext): string {
  if (draft.kind === 'early_reward') return 'Te adelantamos tu premio: ya lo puedes reclamar con tu tarjeta.';
  if (draft.kind === 'coupon') {
    const code = context.coupons.find((coupon) => coupon.id === draft.coupon_id)?.code;
    return code ? `Tienes un cupón: di o escribe ${code} al comprar.` : 'Tienes un cupón para tu próxima compra.';
  }
  const ends = fromLocalInput(benefitEnds(draft, context.sendAt));
  if (context.prepared || !ends) return 'Tu tarjeta suma doble sello por tiempo limitado.';
  const end = new Date(ends);
  if (end.toDateString() !== startOf(context.sendAt).toDateString()) {
    return `Tu tarjeta suma doble sello hasta el ${formatDateTime(ends)}`;
  }
  const time = end.toLocaleTimeString('es-CO', { hour: 'numeric', minute: '2-digit', hour12: true });
  return `Hoy tu tarjeta suma doble sello, hasta las ${time.replace(':00', '')}`;
}

export function loyaltyMessage(draft: LoyaltyDraft, context: LoyaltySendContext): string {
  return draft.message ?? suggestedMessage(draft, context);
}

/** What is missing or wrong, or null; the API checks it again. */
export function loyaltyProblem(draft: LoyaltyDraft, context: LoyaltySendContext): string | null {
  if (draft.kind === 'coupon' && !draft.coupon_id) return 'Escoge el cupón.';
  if (draft.kind === 'double_stamp') {
    const ends = fromLocalInput(benefitEnds(draft, context.sendAt));
    if (!ends) return 'Escoge hasta cuándo dura el doble sello.';
    const lasts = new Date(ends).getTime() - startOf(context.sendAt).getTime();
    if (lasts <= 0) return 'El doble sello debe terminar después de que salga la campaña.';
    if (lasts > DOUBLE_STAMP_MAX_DAYS * DAY_MS) {
      return `El doble sello puede durar hasta ${DOUBLE_STAMP_MAX_DAYS} días.`;
    }
  }
  const message = loyaltyMessage(draft, context).trim();
  if (!message) return 'Escribe el mensaje que verán en su tarjeta.';
  if (message.length > CARD_MESSAGE_MAX) return `El mensaje puede tener hasta ${CARD_MESSAGE_MAX} caracteres.`;
  if (LINK.test(message)) return 'El mensaje de la tarjeta no puede llevar enlaces.';
  return /[{}]/.test(message)
    ? 'El mensaje es igual para todas las personas: quita los datos entre llaves.'
    : null;
}

export function loyaltyContent(
  draft: LoyaltyDraft,
  context: LoyaltySendContext,
): Pick<CampaignContentInput, 'body' | 'loyalty_benefit'> {
  const ends = draft.kind === 'double_stamp' ? fromLocalInput(benefitEnds(draft, context.sendAt)) : null;
  return {
    body: loyaltyMessage(draft, context).trim(),
    loyalty_benefit: {
      kind: draft.kind,
      ...(ends ? { ends_at: ends } : {}),
      ...(draft.kind === 'coupon' && draft.coupon_id ? { coupon_id: draft.coupon_id } : {}),
    },
  };
}

export function draftFromBenefit(campaign: Pick<CrmCampaign, 'body' | 'loyalty_benefit'>): LoyaltyDraft {
  const benefit = campaign.loyalty_benefit;
  if (!benefit) return NEW_LOYALTY_DRAFT;
  // A double stamp already over goes back to the suggested end.
  const over = !benefit.ends_at || new Date(benefit.ends_at).getTime() <= Date.now();
  return {
    kind: benefit.kind,
    ends: over ? null : toLocalInput(benefit.ends_at),
    coupon_id: benefit.coupon_id ?? null,
    message: campaign.body,
  };
}

/** «Doble sello · hasta el 4 de ene, 9:00 p. m.». */
export function benefitText(benefit: CampaignLoyaltyBenefit): string {
  const label = benefitLabel(benefit.kind);
  return benefit.ends_at ? `${label} · hasta el ${formatDateTime(benefit.ends_at)}` : label;
}
