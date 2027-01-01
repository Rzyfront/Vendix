import {
  cleanRules,
  contrast,
  estimateReward,
  EXAMPLE_RULES,
  exampleDesign,
  type LoyaltyProgramRules,
  MIN_CONTRAST,
  missingRule,
  programConditions,
  rewardLabel,
  rewardProductName,
  sameRules,
  unreadableDesign,
} from './program-rules';

const rules = (change: Partial<LoyaltyProgramRules> = {}): LoyaltyProgramRules => ({
  ...EXAMPLE_RULES,
  reward_product_id: 5,
  ...change,
});

describe('Reglas de la tarjeta de fidelidad (QUI-1492)', () => {
  it('al ejemplo solo le falta el producto', () => {
    expect(missingRule(EXAMPLE_RULES)).toBe('Escoge el producto que se gana.');
    expect(missingRule(rules())).toBeNull();
  });

  it.each<[string, Partial<LoyaltyProgramRules>, RegExp]>([
    ['el regalo deja menos de dos compras', { stamps_required: 4, welcome_stamps: 3 }, /al menos dos compras/],
    ['por monto sin monto', { earn_mode: 'amount' }, /cada cuánto dinero/],
    ['por producto sin productos', { earn_mode: 'product' }, /productos o categorías/],
    ['descuento de más de 100 %', { reward_type: 'percent', reward_value: 101 }, /100 %/],
    ['saldo sin valor', { reward_type: 'store_credit' }, /valor del premio/],
  ])('no se puede activar: %s', (_, change, message) => {
    expect(missingRule(rules(change))).toMatch(message);
  });

  it('lo que el modo no usa no cuenta como cambio', () => {
    expect(sameRules(rules(), rules({ amount_per_stamp: 500, max_stamps_per_sale: 9, earn_product_ids: [3] }))).toBe(true);
    expect(sameRules(rules(), rules({ stamps_required: 9 }))).toBe(false);
    expect(cleanRules(rules({ reward_type: 'fixed', reward_value: 10 })).reward_product_id).toBeNull();
    const by_product = { earn_mode: 'product' as const };
    expect(
      sameRules(rules({ ...by_product, earn_product_ids: [2, 1, 2] }), rules({ ...by_product, earn_product_ids: [1, 2] })),
    ).toBe(true);
  });

  describe('costo del premio', () => {
    const facts = { average_sale: 30_000, average_item: null, reward: { cost: 9_000, price: 22_000 } };

    it('el del plan: $9.000 por cada $210.000 vendidos (4,3 %)', () => {
      expect(estimateReward(rules(), facts)).toEqual({
        reward_cost: 9_000, cost_basis: 'cost', sales_per_reward: 210_000, sales_basis: 'history', percent: 4.3,
      });
    });

    it('dice de dónde salió: sin costo usa el precio y sin ventas la compra mínima', () => {
      expect(
        estimateReward(rules(), { ...facts, average_sale: null, reward: { cost: null, price: 22_000 } }),
      ).toMatchObject({ reward_cost: 22_000, cost_basis: 'price', sales_per_reward: 105_000, sales_basis: 'minimum' });
    });

    it('el porcentaje respeta su tope, y por monto cuenta lo que pide cada sello', () => {
      const percent = rules({ reward_type: 'percent', reward_value: 50, reward_max_discount: 10_000 });
      expect(estimateReward(percent, facts)).toMatchObject({ reward_cost: 10_000, cost_basis: 'value' });
      expect(
        estimateReward(rules({ earn_mode: 'amount', amount_per_stamp: 20_000 }), facts),
      ).toMatchObject({ sales_per_reward: 140_000, sales_basis: 'rules' });
    });

    it('sin nada de donde calcular no inventa', () => {
      expect(estimateReward(EXAMPLE_RULES, facts)).toBeNull();
      expect(estimateReward(rules(), { ...facts, reward: null })).toBeNull();
      expect(estimateReward(rules({ min_purchase: 0 }), { ...facts, average_sale: null })).toMatchObject({
        reward_cost: 9_000, sales_per_reward: null, percent: null,
      });
    });
  });

  it('las condiciones llevan inicio, fin y qué pasa con lo ganado', () => {
    const text = programConditions(rules({ terms_text: 'No aplica en festivos.' }), {
      reward_name: 'Hamburguesa',
      starts_at: new Date('2027-01-10T15:00:00Z'),
      // 11:59 p. m. en Bogotá: ya es el día siguiente en UTC.
      ends_at: new Date('2027-03-01T04:59:59.999Z'),
      timezone: 'America/Bogota',
      currency: 'COP',
    }).join('\n');
    expect(text).toContain('de $15.000 o más');
    expect(text).toContain('Con 8 sellos ganas: Hamburguesa gratis.');
    expect(text).toContain('deben pasar 4 horas');
    expect(text).toContain('Vigente desde el 10/01/2027.');
    expect(text).toContain('Termina el 28/02/2027. Los premios ganados valen hasta su fecha.');
    expect(text).toContain('No aplica en festivos.');
  });

  it('los valores salen en la moneda de la tienda', () => {
    const amounts = rules({ earn_mode: 'amount', min_purchase: 1_500, amount_per_stamp: 12.5, reward_type: 'fixed', reward_value: 5 });
    const about = { reward_name: null, starts_at: null, ends_at: null, timezone: 'America/Bogota' };
    const [earn, reward] = programConditions(amounts, { ...about, currency: 'USD' });
    expect(earn).toContain('por cada USD 12,5 en una compra pagada de USD 1.500 o más');
    expect(reward).toBe('Con 8 sellos ganas: USD 5 de descuento.');
    expect(rewardLabel(rules({ reward_type: 'store_credit', reward_value: 10_000 }), null, 'COP')).toBe('$10.000 de saldo a favor');
  });

  it('el premio se llama con su presentación; si no cabe, se acorta el producto', () => {
    const large = { name: 'Grande', sku: 'CAFE-G' };
    expect(rewardProductName({ name: 'Café' }, large)).toBe('Café · Grande');
    expect(rewardProductName({ name: 'Café' }, { ...large, name: null })).toBe('Café · CAFE-G');
    expect(rewardProductName({ name: 'Café' }, null)).toBe('Café');
    expect(rewardProductName(null, large)).toBeNull();
    const long = rewardProductName({ name: 'a'.repeat(255) }, large, 255)!;
    expect(long).toHaveLength(255);
    expect(long).toMatch(/a · Grande$/);
  });

  it('el ejemplo se lee sobre cualquier color de marca, y lo que no se lee se rechaza', () => {
    for (const brand of ['#FFFFFF', '#000000', '#777777', '#A5301E', '#F5B83D', null, 'rojo']) {
      const design = exampleDesign(brand);
      expect(contrast(design.fg_color, design.bg_color)).toBeGreaterThanOrEqual(MIN_CONTRAST);
      expect(unreadableDesign(design)).toBeNull();
    }
    expect(unreadableDesign({ bg_color: '#FFFFFF', fg_color: '#CCCCCC', accent_color: '#000000' })).toMatch(/texto/);
    expect(unreadableDesign({ bg_color: '#FFFFFF', fg_color: '#000000', accent_color: '#FFFF00' })).toMatch(/sellos/);
  });
});
