import { sumAdCounts, sumInvestments, withAdMetrics } from './crm-ads.metrics';

describe('crm-ads metrics (QUI-1216)', () => {
  const counts = {
    chats: 40,
    new_customers: 25,
    opportunities: 6,
    sales_count: 4,
    sales_amount: '1300000',
  };

  it('with investment: cost per chat, cost per sale and return (sales / investment)', () => {
    expect(withAdMetrics(counts, '400000')).toEqual({
      ...counts,
      sales_amount: '1300000.00',
      investment: '400000.00',
      cost_per_chat: '10000.00',
      cost_per_sale: '100000.00',
      roas: '3.25',
    });
  });

  it('without investment: the three columns are empty (null), never zero', () => {
    expect(withAdMetrics(counts, null)).toMatchObject({
      investment: null,
      cost_per_chat: null,
      cost_per_sale: null,
      roas: null,
    });
  });

  it('a ratio over zero sales is empty, the return can be zero', () => {
    const metrics = withAdMetrics(
      { ...counts, sales_count: 0, sales_amount: '0' },
      '50000',
    );
    expect(metrics.cost_per_sale).toBeNull();
    expect(metrics.cost_per_chat).toBe('1250.00');
    expect(metrics.roas).toBe('0.00');
  });

  it('sums counts and only the investments that are set', () => {
    expect(sumAdCounts([counts, { ...counts, sales_amount: '0.50' }])).toEqual({
      chats: 80,
      new_customers: 50,
      opportunities: 12,
      sales_count: 8,
      sales_amount: '1300000.50',
    });
    expect(sumInvestments([null, '100', undefined, '50.5'])).toBe('150.50');
    expect(sumInvestments([null, undefined])).toBeNull();
  });
});
