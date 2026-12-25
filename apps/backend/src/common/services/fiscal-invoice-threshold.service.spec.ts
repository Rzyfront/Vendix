import { VendixHttpException } from 'src/common/errors';
import {
  FiscalInvoiceThresholdService,
  POS_EQUIVALENT_DOCUMENT_UVT_LIMIT,
} from './fiscal-invoice-threshold.service';

/**
 * The 5 UVT frontier is the only thing standing between "POS ticket is legal" and
 * "this sale needed an electronic invoice". Its three fail-open branches are the
 * risky part — each one silently disables the gate, so each gets its own test.
 */
describe('FiscalInvoiceThresholdService', () => {
  const UVT_2026 = 49_799; // representative COP value
  const LIMIT = UVT_2026 * POS_EQUIVALENT_DOCUMENT_UVT_LIMIT;

  function build(options?: {
    invoicing_enabled?: boolean;
    /** UVT oficial de 2026; `null` = no hay ninguna. */
    official?: number | null;
    override?: number;
  }) {
    const official =
      options?.official === undefined ? UVT_2026 : options.official;
    const findMany = jest.fn().mockResolvedValue(
      options?.override
        ? [{ accounting_entity_id: null, year: 2026, value_cop: options.override }]
        : [],
    );
    const globalPrisma = {
      uvt_values: { findMany },
      official_uvt_values: {
        findFirst: jest
          .fn()
          .mockResolvedValue(official ? { year: 2026, value_cop: official } : null),
      },
    } as any;
    const fiscalGate = {
      isAreaEnabled: jest
        .fn()
        .mockResolvedValue(options?.invoicing_enabled ?? true),
    } as any;

    return {
      service: new FiscalInvoiceThresholdService(globalPrisma, fiscalGate),
      findMany,
      fiscalGate,
    };
  }

  const base = {
    organization_id: 7,
    store_id: 3,
    year: 2026,
  };

  it('throws when an anonymous sale exceeds 5 UVT', async () => {
    const { service } = build();

    await expect(
      service.assertInvoiceNotRequired({
        ...base,
        total_amount: LIMIT + 1,
        has_customer: false,
      }),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('allows an anonymous sale exactly at the limit', async () => {
    const { service } = build();

    const evaluation = await service.assertInvoiceNotRequired({
      ...base,
      total_amount: LIMIT,
      has_customer: false,
    });

    expect(evaluation.enforced).toBe(true);
    expect(evaluation.exceeds).toBe(false);
    expect(evaluation.limit_cop).toBe(LIMIT);
  });

  it('fail-open 1: an identified buyer is never blocked, at any amount', async () => {
    const { service, fiscalGate } = build();

    const evaluation = await service.assertInvoiceNotRequired({
      ...base,
      total_amount: LIMIT * 100,
      has_customer: true,
    });

    expect(evaluation.enforced).toBe(false);
    // Short-circuits before touching the fiscal gate: an identified sale can be
    // invoiced regardless of the tenant's fiscal state.
    expect(fiscalGate.isAreaEnabled).not.toHaveBeenCalled();
  });

  it('fail-open 2: invoicing area inactive disables the limit', async () => {
    const { service, findMany } = build({ invoicing_enabled: false });

    const evaluation = await service.assertInvoiceNotRequired({
      ...base,
      total_amount: LIMIT * 10,
      has_customer: false,
    });

    expect(evaluation.enforced).toBe(false);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('fail-open 3: no UVT at all disables the limit instead of blocking every sale', async () => {
    const { service } = build({ official: null });

    const evaluation = await service.assertInvoiceNotRequired({
      ...base,
      total_amount: LIMIT * 10,
      has_customer: false,
    });

    expect(evaluation.enforced).toBe(false);
    expect(evaluation.uvt_value).toBeNull();
  });

  it('uses the organization override before the official UVT', async () => {
    const { service } = build({ override: 40_000 });

    const evaluation = await service.evaluate({
      ...base,
      total_amount: 0,
      has_customer: false,
    });

    expect(evaluation.uvt_value).toBe(40_000);
    expect(evaluation.limit_cop).toBe(200_000);
  });

  it('carries the numbers the cashier needs in the error details', async () => {
    const { service } = build();

    try {
      await service.assertInvoiceNotRequired({
        ...base,
        total_amount: LIMIT + 5000,
        has_customer: false,
        channel: 'pos',
      });
      fail('expected the threshold to throw');
    } catch (error) {
      const details = (error as VendixHttpException).getResponse() as any;
      const payload = details?.details ?? details;
      expect(payload.uvt_value).toBe(UVT_2026);
      expect(payload.limit_cop).toBe(LIMIT);
      expect(payload.total_amount).toBe(LIMIT + 5000);
      expect(payload.channel).toBe('pos');
    }
  });

  describe('readLimit (screens)', () => {
    const cases = [
      {},
      { invoicing_enabled: false },
      { official: null },
      { override: 51_000 },
    ];

    it.each(cases)('answers exactly what evaluate does: %j', async (options) => {
      const expected = await build(options).service.evaluate({
        ...base,
        total_amount: 0,
        has_customer: false,
      });
      const actual = await build(options).service.readLimit({
        organization_id: base.organization_id,
        store_id: base.store_id,
        year: Promise.resolve(base.year),
      });
      expect(actual).toEqual(expected);
    });

    it('asks for the UVT of the year it was given', async () => {
      const { service, findMany } = build();
      const result = await service.readLimit({ ...base, year: Promise.resolve(2027) });
      expect(result.year).toBe(2027);
      expect(JSON.stringify(findMany.mock.calls[0][0])).toContain('2027');
    });

    it('ignores a failed UVT read when invoicing is off, and reports it when on', async () => {
      const read = (invoicing_enabled: boolean) => {
        const { service, findMany } = build({ invoicing_enabled });
        findMany.mockRejectedValue(new Error('db'));
        return service.readLimit({ ...base, year: Promise.resolve(base.year) });
      };
      await expect(read(false)).resolves.toMatchObject({ enforced: false });
      await expect(read(true)).rejects.toThrow('db');
    });
  });
});
