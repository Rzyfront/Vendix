import {
  createBrandTools,
  createCategoryTools,
} from '../../ai-engine/tools/domains/catalog-taxonomy.tools';
import { createPricingTools } from '../../ai-engine/tools/domains/pricing.tools';
import { createProductTaxTools } from '../../ai-engine/tools/domains/product-taxes.tools';
import { createProductTools } from '../../ai-engine/tools/domains/products.tools';
import { createServiceTools } from '../../ai-engine/tools/domains/services.tools';
import { createVariantTools } from '../../ai-engine/tools/domains/variants.tools';
import {
  createCustomerWriteTools,
  createOrderWriteTools,
  createProductWriteTools,
} from '../../ai-engine/tools/domains/writes.tools';
import type { ReadBackCase } from './case';

const ok = (value?: unknown) => jest.fn().mockResolvedValue(value);

const PRODUCT = { id: 12, name: 'Pan', state: 'active', base_price: 500 };
const TIER = { id: 2, name: 'Mayorista', kind: 'customer_tier', is_active: true };
const VARIANT_TARGET = {
  variant: { id: 9, sku: 'A', price_override: 1 },
  product: { id: 1, name: 'Pan', state: 'active', product_type: 'physical' },
  siblings: [],
  hasActiveReservations: false,
  onHandUnits: 0,
};

const productTools = (productsService: Record<string, unknown>) =>
  createProductTools({ productsService } as any);

export const CATALOG_CASES: ReadBackCase[] = [
  {
    name: 'update_product',
    args: { product_id: 12, base_price: 1000 },
    build: (read) => productTools({ findOne: read, update: ok({}) }),
    before: [PRODUCT],
    saved: { ...PRODUCT, base_price: 777 },
    truth: '777',
  },
  {
    name: 'deactivate_product',
    args: { product_id: 12 },
    build: (read) => productTools({ findOne: read, deactivate: ok({}) }),
    before: [PRODUCT],
    saved: { ...PRODUCT, name: 'nombre-leido', state: 'inactive' },
    truth: 'nombre-leido',
  },
  {
    name: 'archive_product',
    args: { product_id: 12, confirmed_total_units: 0, confirmed_total_value: 0 },
    build: (read) =>
      productTools({
        findProductArchivePreviewForAgent: ok({
          product: PRODUCT,
          plan: {
            total_units: 0,
            total_value: 0,
            lines: [],
            out_of_scope_units: 0,
            out_of_scope: [],
            zero_cost_units: 0,
          },
          hasActiveReservations: false,
        }),
        remove: ok({}),
        findProductCardsForAgent: read,
      }),
    before: [],
    saved: [{ id: 12, name: 'nombre-leido', state: 'archived' }],
    truth: 'nombre-leido',
  },
  {
    name: 'manage_product_images',
    args: { action: 'remove', image_id: 5 },
    build: (read) =>
      productTools({
        findProductImageForAgent: ok({
          id: 5,
          product_id: 12,
          image_url: 'clave',
          is_main: false,
          product: PRODUCT,
        }),
        removeImage: ok({}),
        findProductImagesForAgent: read,
      }),
    before: [],
    saved: [{ id: 777, is_main: true, variant_ids: [] }],
    truth: '777',
  },
  {
    name: 'set_product_promotions',
    args: { product_id: 12, promotion_ids: [2] },
    build: (read) =>
      productTools({
        findOne: ok(PRODUCT),
        findPromotionsByIdsForAgent: ok([{ id: 2, name: 'Promo' }]),
        getProductPromotions: read,
        updateProductPromotions: ok([]),
      }),
    before: [[]],
    saved: [{ id: 2, name: 'nombre-leido', state: 'active' }],
    truth: 'nombre-leido',
  },
  {
    name: 'generate_online_purchase_link',
    args: { product_id: 12 },
    build: (read) =>
      productTools({
        findOnlinePurchaseContextForAgent: read,
        generateOnlinePurchaseLink: ok({ online_purchase_url: 'enlace' }),
      }),
    before: [{ product: PRODUCT, ready: true, pending_url: 'enlace' }],
    saved: { product: { ...PRODUCT, online_purchase_url: 'enlace-leido' } },
    truth: 'enlace-leido',
  },
  {
    name: 'create_variant',
    args: { product_id: 1, sku: 'A' },
    build: (read) =>
      createVariantTools({
        productsService: {
          findProductVariantWriteContextForAgent: ok({
            product: VARIANT_TARGET.product,
            variants: [],
            baseHasActiveReservations: false,
            recipeComponentCount: 0,
          }),
          createVariant: ok({ id: 9 }),
          findVariantWriteTargetForAgent: read,
        },
      } as any),
    before: [],
    saved: {
      ...VARIANT_TARGET,
      variant: { id: 9, sku: 'A', name: 'nombre-leido' },
    },
    truth: 'nombre-leido',
  },
  {
    name: 'update_variant',
    args: { product_variant_id: 9, price_override: 100 },
    build: (read) =>
      createVariantTools({
        productsService: {
          findVariantWriteTargetForAgent: read,
          updateVariant: ok({}),
        },
      } as any),
    before: [VARIANT_TARGET],
    saved: {
      ...VARIANT_TARGET,
      variant: { id: 9, sku: 'A', price_override: 777 },
    },
    truth: '777',
  },
  {
    name: 'delete_variant',
    args: { product_variant_id: 9 },
    build: (read) =>
      createVariantTools({
        productsService: {
          findVariantWriteTargetForAgent: ok(VARIANT_TARGET),
          removeVariant: ok({}),
          findProductVariantWriteContextForAgent: read,
        },
      } as any),
    before: [],
    saved: { product: { id: 1 }, variants: [{ id: 10 }] },
    truth: '"variantes_del_producto":1',
  },
  {
    name: 'manage_product_price_tiers',
    args: { action: 'assign', price_tier_id: 2, product_ids: [1] },
    build: (read) =>
      createPricingTools({
        priceTiersService: { findOne: ok(TIER) },
        productsBulkEditService: {
          preview: read,
          apply: ok({
            successful: 1,
            failed: 0,
            results: [{ id: 1, status: 'success' }],
          }),
        },
      } as any),
    before: [
      {
        items: [
          {
            id: 1,
            name: 'Pan',
            status: 'ok',
            changes: [{ field: 'price_tiers' }],
          },
        ],
      },
    ],
    saved: {
      items: [{ id: 1, name: 'nombre-leido', status: 'ok', changes: [] }],
    },
    truth: 'nombre-leido',
  },
  {
    name: 'manage_price_tiers',
    args: { action: 'deactivate', price_tier_id: 2 },
    build: (read) =>
      createPricingTools({
        priceTiersService: { findOne: read, softDelete: ok({}) },
      } as any),
    before: [TIER],
    saved: { ...TIER, name: 'nombre-leido', is_active: false },
    truth: 'nombre-leido',
  },
  {
    name: 'set_product_tier_override',
    args: { product_id: 1, price_tier_id: 2, override_price: 100 },
    build: (read) =>
      createPricingTools({
        priceTiersService: {
          findOne: ok(TIER),
          findOverridesByProduct: read,
          upsertProductOverride: ok({}),
        },
        productsService: {
          findProductVariantWriteContextForAgent: ok({
            product: { id: 1, name: 'Pan' },
            variants: [],
          }),
        },
      } as any),
    before: [[]],
    saved: [{ price_tier_id: 2, variant_id: null, override_price: 777 }],
    truth: '777',
  },
  {
    name: 'revert_product_tax_changes',
    args: { batch_id: 'lote' },
    build: (read) =>
      createProductTaxTools({
        taxReview: {
          revertBatch: ok({
            applied: 1,
            failed: 0,
            results: [{ product_id: 1, status: 'applied' }],
          }),
          loadProducts: read,
        },
      } as any),
    before: [],
    saved: [
      {
        id: 1,
        name: 'nombre-leido',
        assignments: [],
        iva_excluded: false,
        fiscal_category_code: null,
      },
    ],
    truth: 'nombre-leido',
  },
  {
    name: 'assign_products_to_category',
    args: { category_id: 3, mode: 'add', product_ids: [1] },
    build: (read) =>
      createCategoryTools({
        categoriesService: {
          findOne: ok({ id: 3, name: 'Bebidas' }),
          assignProducts: ok({ added: 1, removed: 0, unchanged: 0 }),
          getProductIds: read,
        },
      } as any),
    before: [],
    saved: { product_ids: [1], total: 777 },
    truth: '777',
  },
  {
    name: 'assign_products_to_brand',
    args: { brand_id: 3, mode: 'add', product_ids: [1] },
    build: (read) =>
      createBrandTools({
        brandsService: {
          findOne: ok({ id: 3, name: 'Marca' }),
          assignProducts: ok({ added: 1, removed: 0, unchanged: 0 }),
          getProductIds: read,
        },
      } as any),
    before: [],
    saved: { product_ids: [1], total: 777 },
    truth: '777',
  },
  {
    name: 'manage_service',
    args: { action: 'update', product_id: 4, base_price: 100 },
    build: (read) =>
      createServiceTools({
        productsService: { findOne: read, update: ok({}) },
        providersService: { getProvidersForService: ok([]) },
      } as any),
    before: [{ ...PRODUCT, id: 4, product_type: 'service' }],
    saved: { ...PRODUCT, id: 4, product_type: 'service', base_price: 777 },
    truth: '777',
  },
  {
    name: 'manage_service_plan',
    args: { action: 'remove_departure', product_id: 4, departure_id: 8 },
    build: (read) =>
      createServiceTools({
        productsService: {
          findOne: ok({
            id: 4,
            name: 'Tour',
            product_type: 'service',
            service_pricing_type: 'package',
          }),
        },
        servicePlansService: { getPlan: read, updateDeparture: ok({ id: 8 }) },
      } as any),
    before: [{ departures: [{ id: 8, seats_sold: 0, status: 'open' }] }],
    saved: {
      product_id: 4,
      is_plan: true,
      departures: [{ id: 8, status: 'cancelled', capacity: 777 }],
      activities: [],
    },
    truth: '777',
  },
  {
    name: 'update_product_price',
    args: { product_id: 1, new_price: 200 },
    build: (read) =>
      createProductWriteTools({
        productsService: {
          findProductForPriceChangeForAgent: read,
          hasActiveStockReservationsForAgent: ok(false),
          update: ok({}),
        },
      } as any),
    before: [{ ...PRODUCT, id: 1, product_variants: [] }],
    saved: { ...PRODUCT, id: 1, base_price: 777, product_variants: [] },
    truth: '777',
  },
  {
    name: 'create_product',
    args: { name: 'Pan', base_price: 1 },
    build: (read) =>
      createProductWriteTools({
        productsService: {
          findProductUniquenessConflictsForAgent: ok({}),
          create: ok({ id: 5, name: 'Pan' }),
          findOne: read,
        },
      } as any),
    before: [],
    saved: { id: 5, name: 'nombre-leido', base_price: 1 },
    truth: 'nombre-leido',
  },
  {
    name: 'upsert_customer',
    args: { customer_id: 3, phone: '123' },
    build: (read) =>
      createCustomerWriteTools({
        customersService: { findOne: read, update: ok({}) },
      } as any),
    before: [{ id: 3, first_name: 'Ana', last_name: 'Ruiz' }],
    saved: { id: 3, first_name: 'Ana', last_name: 'Ruiz', phone: '777' },
    truth: '777',
  },
  {
    name: 'create_dispatch_note',
    args: { order_id: 4 },
    build: (read) =>
      createOrderWriteTools({
        dispatchNotesService: {
          findOrderForDispatchPlanForAgent: ok({
            state: 'processing',
            delivery_type: 'pickup',
            order_items: [{ id: 1, quantity: 2 }],
          }),
          getByOrder: ok([]),
          createFromOrder: ok({ id: 6 }),
          findOne: read,
        },
        dispatchTickets: { printCreated: ok({}) },
      } as any),
    before: [],
    saved: {
      id: 6,
      dispatch_number: 'numero-leido',
      status: 'draft',
      dispatch_note_items: [],
    },
    truth: 'numero-leido',
  },
];
