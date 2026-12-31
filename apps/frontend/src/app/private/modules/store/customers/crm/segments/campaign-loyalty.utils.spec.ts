import { CampaignCoupon, CrmSegment } from '../shared/crm-segments.interface';
import {
  LOYALTY_AUDIENCES,
  LoyaltyDraft,
  LoyaltySendContext,
  NEW_LOYALTY_DRAFT,
  benefitEnds,
  draftFromBenefit,
  loyaltyContent,
  loyaltyMessage,
  loyaltyProblem,
  segmentOfPreset,
} from './campaign-loyalty.utils';
import { campaignChannels, prizeCostText } from './segments.utils';

const local = (day: number, hour: number) => new Date(2099, 0, day, hour).toISOString();
const context = (sendAt: string | null, over: Partial<LoyaltySendContext> = {}): LoyaltySendContext => ({
  sendAt,
  prepared: false,
  coupons: [{ id: 5, code: 'VUELVE', name: 'Vuelve' } as CampaignCoupon],
  ...over,
});
const draft = (over: Partial<LoyaltyDraft> = {}): LoyaltyDraft => ({ ...NEW_LOYALTY_DRAFT, ...over });

describe('loyalty card campaigns (QUI-1492)', () => {
  it('the card is a channel only with the function on', () => {
    expect(campaignChannels(false)).toEqual(['whatsapp', 'sms', 'email']);
    expect(campaignChannels(true)).toEqual(['whatsapp', 'sms', 'email', 'loyalty_card']);
  });

  it('a double stamp lasts until 9 p. m. of its day; late at night, of the next one', () => {
    expect(benefitEnds(draft(), local(5, 10))).toBe('2099-01-05T21:00');
    expect(benefitEnds(draft(), local(5, 20))).toBe('2099-01-06T21:00');
    expect(loyaltyMessage(draft(), context(local(5, 10)))).toContain('Hoy tu tarjeta suma doble sello, hasta las 9');
    // Saved for another day: it does not name one.
    expect(loyaltyMessage(draft(), context(local(5, 10), { prepared: true }))).toBe(
      'Tu tarjeta suma doble sello por tiempo limitado.',
    );
  });

  it('says what is missing or wrong before going on', () => {
    const at = context(local(5, 10));
    expect(loyaltyProblem(draft(), at)).toBeNull();
    expect(loyaltyProblem(draft({ ends: '2099-01-05T09:00' }), at)).toContain('después de que salga');
    expect(loyaltyProblem(draft({ ends: '2099-01-12T10:01' }), at)).toContain('hasta 7 días');
    expect(loyaltyProblem(draft({ ends: '' }), at)).toContain('hasta cuándo');
    expect(loyaltyProblem(draft({ kind: 'coupon' }), at)).toBe('Escoge el cupón.');
    expect(loyaltyProblem(draft({ message: 'Mira www.ejemplo.com' }), at)).toContain('enlaces');
    expect(loyaltyProblem(draft({ message: 'Hola {first_name}' }), at)).toContain('llaves');
    expect(loyaltyProblem(draft({ message: 'x'.repeat(161) }), at)).toContain('160');
    expect(loyaltyProblem(draft({ message: ' ' }), at)).toContain('Escribe el mensaje');
  });

  it('sends only what each benefit needs, and reopens it', () => {
    const at = context(local(5, 10));
    expect(loyaltyContent(draft(), at).loyalty_benefit).toEqual({ kind: 'double_stamp', ends_at: local(5, 21) });
    expect(loyaltyContent(draft({ kind: 'early_reward', ends: '2099-01-06T10:00', coupon_id: 5 }), at)).toEqual({
      body: 'Te adelantamos tu premio: ya lo puedes reclamar con tu tarjeta.',
      loyalty_benefit: { kind: 'early_reward' },
    });
    expect(loyaltyContent(draft({ kind: 'coupon', coupon_id: 5 }), at)).toEqual({
      body: 'Tienes un cupón: di o escribe VUELVE al comprar.',
      loyalty_benefit: { kind: 'coupon', coupon_id: 5 },
    });
    expect(
      draftFromBenefit({ body: 'Hola', loyalty_benefit: { kind: 'double_stamp', ends_at: local(5, 21) } as never }),
    ).toEqual({ kind: 'double_stamp', ends: '2099-01-05T21:00', coupon_id: null, message: 'Hola' });
    // Already over: back to the suggested end.
    expect(
      draftFromBenefit({ body: 'Hola', loyalty_benefit: { kind: 'double_stamp', ends_at: '2020-01-01T00:00:00Z' } as never }).ends,
    ).toBeNull();
  });

  it('an audience reuses the segment that asks exactly the same', () => {
    const [one] = LOYALTY_AUDIENCES;
    const segment = (id: number, over: Partial<CrmSegment> = {}) =>
      ({ id, name: 'x', is_dynamic: true, filter: one.filter, ...over }) as CrmSegment;
    const wider = { op: 'and' as const, rules: [...one.filter.rules, { field: 'orders_count', cmp: 'gte' as const, value: 1 }] };
    expect(segmentOfPreset([segment(1, { filter: wider }), segment(2, { is_dynamic: false }), segment(3)], one)?.id).toBe(3);
    expect(segmentOfPreset([], one)).toBeUndefined();
  });

  it('the cost of the rewards says when it cannot be known', () => {
    const money = (amount: number) => `$${amount}`;
    expect(prizeCostText({ amount: 1250, currency: 'COP', basis: 'value' }, money)).toBe('$1250');
    expect(prizeCostText({ amount: null, currency: 'COP', basis: 'cost' }, money)).toBe('Sin datos para calcularlo');
  });
});
