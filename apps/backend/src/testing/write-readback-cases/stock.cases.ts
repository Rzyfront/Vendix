import { createInventoryTransferTools } from '../../ai-engine/tools/domains/inventory-transfers.tools';
import { createInventoryTools } from '../../ai-engine/tools/domains/inventory.tools';
import {
  createMenuTools,
  createProductionTools,
  createRecipeTools,
} from '../../ai-engine/tools/domains/menus.tools';
import { createInventoryWriteTools } from '../../ai-engine/tools/domains/stock-adjust.tools';
import { createSupplierTools } from '../../ai-engine/tools/domains/suppliers.tools';
import { createTablesTools } from '../../ai-engine/tools/domains/tables.tools';
import type { ReadBackCase } from './case';

const STOCK_CONTEXT = {
  products: [
    {
      id: 1,
      name: 'Gaseosa',
      state: 'active',
      product_type: 'physical',
      is_combo: false,
      is_batch_produced: false,
      track_inventory: true,
      cost_price: 100,
      product_variants: [],
    },
  ],
  levels: [],
  locations: [{ id: 4, name: 'Bodega', is_active: true }],
  reservations: [],
  movements: [],
  allowOversell: false,
};

const TRANSFER = {
  id: 8,
  transfer_number: 'TR-8',
  status: 'pending',
  stock_transfer_items: [{ id: 1, product_id: 1, quantity: 1 }],
};

const SPLIT = {
  split_group_id: 21,
  source_version: 'v1',
  pending_to_split: '100.00',
  accounts: [],
};

export const STOCK_CASES: ReadBackCase[] = [
  {
    name: 'adjust_stock',
    args: { product_id: 1, quantity_after: 5 },
    build: (read) =>
      createInventoryWriteTools({
        adjustmentsService: {
          loadStockAdjustmentContextForAgent: read,
          createAdjustment: jest.fn().mockResolvedValue({
            id: 1,
            product_id: 1,
            location_id: 4,
            quantity_before: 0,
            quantity_after: 5,
            quantity_change: 5,
          }),
        },
      } as any),
    before: [STOCK_CONTEXT],
    saved: {
      ...STOCK_CONTEXT,
      levels: [
        {
          product_id: 1,
          product_variant_id: null,
          location_id: 4,
          quantity_on_hand: 777,
        },
      ],
    },
    truth: '777',
  },
  {
    name: 'manage_stock_transfers',
    args: { action: 'approve', transfer_id: 8 },
    build: (read) =>
      createInventoryTools({
        transfersService: {
          findOne: read,
          approve: jest.fn().mockResolvedValue({ status: 'in_transit' }),
        },
      } as any),
    before: [TRANSFER],
    saved: { ...TRANSFER, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'create_stock_transfer',
    args: {
      mode: 'draft',
      from_location_id: 4,
      to_location_id: 5,
      items: [{ product_id: 1, quantity: 1 }],
    },
    build: (read) =>
      createInventoryTransferTools({
        transfersService: {
          findOne: read,
          create: jest.fn().mockResolvedValue({ id: 8 }),
        },
      } as any),
    before: [],
    saved: { ...TRANSFER, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'approve_stock_adjustment',
    args: { adjustment_ids: [3] },
    build: (read) =>
      createInventoryTools({
        adjustmentsService: {
          getAdjustmentById: read,
          approveAdjustment: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [{ id: 3 }],
    saved: { id: 777, approved_at: '2026-12-24' },
    truth: '777',
  },
  {
    name: 'manage_locations',
    args: { action: 'update', location_id: 4, name: 'Bodega 2' },
    build: (read) =>
      createInventoryTools({
        locationsService: {
          findOne: read,
          update: jest.fn().mockResolvedValue({ name: 'Bodega 2' }),
        },
      } as any),
    before: [{ id: 4, name: 'Bodega', is_active: true }],
    saved: { id: 4, name: 'nombre-leido', is_active: true },
    truth: 'nombre-leido',
  },
  {
    name: 'release_stock_reservations',
    args: { scope: 'all', consequence_ack: 'LIBERAR TODAS LAS RESERVAS' },
    build: (read) =>
      createInventoryTools({
        adjustmentsService: {
          getActiveReservationsSummary: read,
          releaseAllReservations: jest
            .fn()
            .mockResolvedValue({ released_count: 1, total_quantity: 1 }),
        },
      } as any),
    before: [{ active_count: 1, total_quantity: 1 }],
    saved: { active_count: 0, total_quantity: 777 },
    truth: '777',
  },
  {
    name: 'manage_suppliers',
    args: { action: 'update', supplier_id: 2, name: 'Nuevo' },
    build: (read) =>
      createSupplierTools({
        suppliersService: {
          findOne: read,
          update: jest.fn().mockResolvedValue({ id: 2, name: 'Nuevo' }),
        },
      } as any),
    before: [{ id: 2, name: 'Viejo', state: 'active' }],
    saved: { id: 2, name: 'nombre-leido', state: 'active' },
    truth: 'nombre-leido',
  },
  {
    name: 'manage_recipe',
    args: { action: 'update', recipe_id: 21, yield_quantity: 2 },
    build: (read) =>
      createRecipeTools({
        recipesService: {
          findOne: read,
          update: jest.fn().mockResolvedValue({ id: 21 }),
        },
      } as any),
    before: [{ id: 21, product_id: 1 }],
    saved: { id: 21, yield_quantity: 777, items: [] },
    truth: '777',
  },
  {
    name: 'manage_menu',
    args: { action: 'update-menu', menu_id: 5, name: 'Carta' },
    build: (read) =>
      createMenuTools({
        menusService: {
          findOne: jest.fn().mockResolvedValue({ id: 5, name: 'Vieja' }),
          findFull: read,
          update: jest.fn().mockResolvedValue({ id: 5 }),
        },
      } as any),
    before: [],
    saved: { id: 5, name: 'nombre-leido', is_active: true },
    truth: 'nombre-leido',
  },
  {
    name: 'manage_production_order',
    args: { action: 'start', order_id: 6 },
    build: (read) =>
      createProductionTools({
        productionOrdersService: {
          findOne: read,
          start: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [{ id: 6, status: 'draft' }],
    saved: { id: 6, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'manage_tables',
    args: { action: 'update', table_id: 3, capacity: 4 },
    build: (read) =>
      createTablesTools({
        tablesService: {
          findOne: read,
          update: jest.fn().mockResolvedValue({ id: 3, name: 'Mesa 3' }),
        },
      } as any),
    before: [{ id: 3, name: 'Mesa 3' }],
    saved: { id: 3, name: 'Mesa 3', capacity: 777 },
    truth: '777',
  },
  {
    name: 'manage_table_session',
    args: { action: 'close', session_id: 55 },
    build: (read) =>
      createTablesTools({
        tableSessionsService: {
          findOne: read,
          closeSession: jest.fn().mockResolvedValue({ id: 55 }),
        },
      } as any),
    before: [{ id: 55, closed_at: null }],
    saved: { id: 55, closed_at: 'now', order: { grand_total: 777 } },
    truth: '777',
  },
  {
    name: 'split_bill',
    args: { order_id: 501, mode: 'equal', n_splits: 2 },
    build: (read) =>
      createTablesTools({
        splitOrderService: {
          preview: jest.fn().mockResolvedValue(SPLIT),
          splitByAmount: jest.fn().mockResolvedValue(SPLIT),
          getSplit: read,
        },
      } as any),
    before: [],
    saved: { ...SPLIT, pending_to_split: '777.00' },
    truth: '777',
  },
];
