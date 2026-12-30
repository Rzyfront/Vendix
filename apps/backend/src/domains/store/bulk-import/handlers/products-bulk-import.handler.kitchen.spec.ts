import { ProductsBulkImportHandler } from './products-bulk-import.handler';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import type { BulkImportDryRunContext } from '../bulk-import.types';

describe('ProductsBulkImportHandler — estación con entrega en comanda (QUI-1518)', () => {
  const buildContext = (
    mapped: Record<string, string>,
  ): BulkImportDryRunContext =>
    ({
      store_id: 10,
      organization_id: 1,
      user_id: 42,
      permissions: ['store:products:create'],
      raw_rows: [{ row_number: 2, raw: mapped, mapped }],
      headers: [],
      mapped_columns: [],
      unmapped_with_data: [],
      missing_required: [],
      untrusted_warnings: [],
      input: {
        entity: 'products',
        mode: 'upsert',
        row_offset: 0,
        row_limit: 1000,
        uniqueness_rule: 'reject',
        orphan_variant_policy: 'ask',
      },
    }) as BulkImportDryRunContext;

  it.each([
    ['hybrid', 'selected', true, false],
    ['hybrid', 'all', null, false],
    ['hybrid', 'all', false, true],
    ['hybrid', 'selected', null, true],
  ])(
    'KDS «No» en %s con comanda en %s y paper_delivery=%s → avisa estación no aplica: %s',
    async (kitchen_mode, paper_delivery_mode, paper_delivery, warns) => {
      const prisma: any = {
        products: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 1,
              sku: 'AG-1',
              name: 'Agua',
              base_price: 3000,
              has_multiple_price_tiers: false,
              product_type: 'physical',
              kds_id: null,
              kds_delivery: false,
              paper_delivery,
            },
          ]),
        },
        product_variants: { findMany: jest.fn().mockResolvedValue([]) },
        stores: {
          findUnique: jest.fn().mockResolvedValue({
            industries: ['restaurant'],
            store_settings: {
              settings: { restaurant: { kitchen_mode, paper_delivery_mode } },
            },
          }),
        },
        kds: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ id: 10, name: 'Parrilla', is_active: true }]),
        },
      };

      const handler = new ProductsBulkImportHandler(
        prisma,
        { uploadProducts: jest.fn() } as any,
        new BulkColumnMapperService(),
      );

      const out = await handler.dryRun(
        buildContext({
          name: 'Agua',
          sku: 'AG-1',
          base_price: '3000',
          kitchen_station: 'Parrilla',
        }),
      );

      const codes = out.rows[0].issues.map((i) => i.code);
      expect(codes.includes('KITCHEN_STATION_ONLY_PREPARED')).toBe(warns);
    },
  );
});
