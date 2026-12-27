import {
  buildPaymentInstructions,
  buildPaymentMethodsWhere,
  canCollectOnPage,
  listOnlinePageMethods,
  onlyAddiCollects,
  ONLINE_PAGE_PROCESSING_MODES,
  toPublicPaymentMethod,
} from './online-payment-methods.util';

describe('online-payment-methods.util', () => {
  describe('buildPaymentMethodsWhere', () => {
    it('hides cash unless the buyer picks up, and wallet unless authenticated', () => {
      const where = buildPaymentMethodsWhere({
        allowedModes: ['DIRECT', 'ONLINE'] as any,
        isPickup: false,
        isAuthenticated: false,
      });
      expect(where).toEqual({
        state: 'enabled',
        AND: [
          { system_payment_method: { processing_mode: { in: ['DIRECT', 'ONLINE'] } } },
          { system_payment_method: { type: { not: 'cash' } } },
          { system_payment_method: { NOT: { type: 'wallet' } } },
        ],
      });
    });

    it('keeps cash and wallet filters off for authenticated pickup', () => {
      const where = buildPaymentMethodsWhere({
        allowedModes: ['DIRECT'] as any,
        isPickup: true,
        isAuthenticated: true,
      });
      expect(where.AND).toHaveLength(1);
    });

    it('the payment page modes exclude cash on delivery', () => {
      expect(ONLINE_PAGE_PROCESSING_MODES).not.toContain('ON_DELIVERY');
    });
  });

  describe('buildPaymentInstructions', () => {
    it('whitelists bank transfer fields and drops empties', () => {
      expect(
        buildPaymentInstructions('bank_transfer', {
          bank_name: 'Bancolombia',
          account_number: '123',
          secret_token: 'x',
          instructions: '',
        }),
      ).toEqual({ bank_name: 'Bancolombia', account_number: '123' });
    });

    it('returns null for other types or empty config', () => {
      expect(buildPaymentInstructions('wompi', { a: 1 })).toBeNull();
      expect(buildPaymentInstructions('bank_transfer', {})).toBeNull();
      expect(buildPaymentInstructions('voucher', null)).toBeNull();
    });
  });

  describe('toPublicPaymentMethod', () => {
    it('maps a store method and attaches instructions only when present', () => {
      const row = {
        id: 4,
        display_name: null,
        min_amount: null,
        max_amount: null,
        custom_config: { voucher_instructions: 'Llama', private: 'x' },
        system_payment_method: {
          display_name: 'Bono',
          type: 'voucher',
          provider: 'x',
          processing_mode: 'ONLINE',
          logo_url: null,
        },
      };
      expect(toPublicPaymentMethod(row as any)).toEqual({
        id: 4,
        name: 'Bono',
        type: 'voucher',
        provider: 'x',
        processing_mode: 'ONLINE',
        logo_url: null,
        min_amount: null,
        max_amount: null,
        payment_instructions: { voucher_instructions: 'Llama' },
      });
    });
  });

  // QUI-1063 — one listing for the payment page and the hotel booking engine.
  describe('listOnlinePageMethods / canCollectOnPage', () => {
    const row = (type: string, extra: Record<string, unknown> = {}) => ({
      id: type === 'bank_transfer' ? 8 : 9,
      display_name: null,
      min_amount: null,
      max_amount: null,
      custom_config: null,
      system_payment_method: { display_name: type, type, provider: null, processing_mode: 'ONLINE', logo_url: null },
      ...extra,
    });
    const reader = (rows: unknown[]) => ({ store_payment_methods: { findMany: jest.fn(async () => rows) } });

    it('reads the online methods without cash or wallet, in display order', async () => {
      const prisma = reader([]);
      await listOnlinePageMethods(prisma, 1000);
      expect(prisma.store_payment_methods.findMany).toHaveBeenCalledWith({
        where: buildPaymentMethodsWhere({
          allowedModes: ONLINE_PAGE_PROCESSING_MODES,
          isPickup: false,
          isAuthenticated: false,
        }),
        include: { system_payment_method: true },
        orderBy: { display_order: 'asc' },
      });
    });

    it('classifies Wompi, transfer (with its id) and instructions-only, and skips the rest and out-of-range amounts', async () => {
      const methods = await listOnlinePageMethods(
        reader([
          row('wompi'),
          row('bank_transfer', { custom_config: { bank_name: 'Bancolombia' } }),
          row('voucher', { custom_config: { voucher_instructions: 'Paga en caja' } }),
          row('card'),
          row('wompi', { min_amount: '5000' }),
        ]),
        1000,
      );
      expect(methods).toEqual([
        { kind: 'wompi', name: 'wompi', logo_url: null },
        { id: 8, kind: 'transfer', name: 'bank_transfer', logo_url: null, payment_instructions: { bank_name: 'Bancolombia' } },
        { kind: 'info', name: 'voucher', logo_url: null, payment_instructions: { voucher_instructions: 'Paga en caja' } },
      ]);
    });

    it('only Wompi or a transfer can collect the amount; instructions alone cannot', () => {
      expect(canCollectOnPage([{ kind: 'transfer', name: 't', logo_url: null }])).toBe(true);
      expect(canCollectOnPage([{ kind: 'wompi', name: 'w', logo_url: null }])).toBe(true);
      expect(canCollectOnPage([{ kind: 'info', name: 'i', logo_url: null }])).toBe(false);
      expect(canCollectOnPage([])).toBe(false);
    });

    it('says when only Addi can collect', () => {
      const addi = { kind: 'addi' as const, name: 'a', logo_url: null };
      expect(onlyAddiCollects([addi, { kind: 'info', name: 'i', logo_url: null }])).toBe(true);
      expect(onlyAddiCollects([addi, { kind: 'wompi', name: 'w', logo_url: null }])).toBe(false);
      expect(onlyAddiCollects([])).toBe(false);
    });
  });
});
