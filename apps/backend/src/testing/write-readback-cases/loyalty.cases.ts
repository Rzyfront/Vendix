import { createLoyaltyCampaignTools } from '../../ai-engine/tools/domains/loyalty-campaign.tools';
import { createLoyaltyTools } from '../../ai-engine/tools/domains/loyalty.tools';
import { EXAMPLE_RULES, exampleDesign } from '../../domains/store/loyalty/programs/program-rules';
import type { ReadBackCase } from './case';

const ok = (value: unknown) => jest.fn().mockResolvedValue(value);

const design = { name: 'Tarjeta', card_title: null, icon: 'star', ...exampleDesign(null) };
const program = (over: Record<string, unknown> = {}) => ({
  id: 5,
  status: 'draft',
  version: 1,
  is_owner: true,
  owner_store_name: 'Tienda',
  ends_on: null,
  design,
  rules: { ...EXAMPLE_RULES, reward_product_id: 9 },
  reward_label: 'Café gratis',
  earn_products: [],
  earn_categories: [],
  conditions: [],
  missing: null,
  counts: { cards: 0, half_way: 0, live_rewards: 0 },
  stores: [],
  ...over,
});
const overview = (current: unknown) => ({
  store: { id: 7, name: 'Tienda', timezone: 'America/Bogota' },
  program: current,
  previous: null,
  example: { design, rules: EXAMPLE_RULES },
});
const card = (stamps: number) => ({
  id: 4,
  status: 'active',
  cycle_no: 1,
  customer_name: 'Ana',
  stamps,
  stamps_required: 8,
  rewards: 0,
  voidable_rewards: 0,
});

const programTools = (read: jest.Mock) =>
  createLoyaltyTools({
    programs: { overview: read, create: ok({}), update: ok({}), activate: ok({}), pause: ok({}) },
  } as any);

export const LOYALTY_CASES: ReadBackCase[] = [
  {
    name: 'save_loyalty_program',
    label: 'crear',
    args: { name: 'Nueva' },
    build: programTools,
    before: [overview(null)],
    saved: overview(program({ design: { ...design, name: 'nombre-leido' } })),
    truth: 'nombre-leido',
  },
  {
    name: 'save_loyalty_program',
    label: 'cambiar',
    args: { stamps_required: 10 },
    build: programTools,
    before: [overview(program())],
    saved: overview(program({ conditions: ['condicion-leida'] })),
    truth: 'condicion-leida',
  },
  {
    name: 'activate_loyalty_program',
    args: { accept_brand: true },
    build: programTools,
    before: [overview(program())],
    saved: overview(program({ status: 'active' })),
    truth: 'Activa',
  },
  {
    name: 'pause_loyalty_program',
    args: {},
    build: programTools,
    before: [overview(program({ status: 'active' }))],
    saved: overview(program({ status: 'paused' })),
    truth: 'En pausa',
  },
  {
    name: 'adjust_loyalty_stamps',
    args: { card_id: 4, stamps: 1, reason: 'No se registró en la caja' },
    build: (read) => createLoyaltyTools({ customers: { detail: read, adjust: ok({}) } } as any),
    before: [card(2)],
    saved: card(77),
    truth: '77',
  },
  {
    name: 'prepare_loyalty_campaign',
    args: { name: 'Vuelve', segment_ids: [1], benefit: 'early_reward', message: 'Te regalamos el premio' },
    build: (read) =>
      createLoyaltyCampaignTools({
        crmCampaignsService: { create: ok({ id: 6, name: 'Vuelve', estimate: { recipients: 3 } }), get: read },
      } as any),
    before: [],
    saved: { id: 6, name: 'nombre-leido', status: 'draft', body: 'Hola' },
    truth: 'nombre-leido',
  },
];
