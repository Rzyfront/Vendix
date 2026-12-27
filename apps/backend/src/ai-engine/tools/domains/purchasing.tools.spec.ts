import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  createPurchasingTools,
  PurchasingToolDeps,
} from './purchasing.tools';
import { RegisteredTool } from '../interfaces/tool.interface';

/**
 * Track B paso 5 — contrato O-33..O-36 (compras).
 *
 * Patrón canónico T4: (a) happy/sad, (b) snapshot de salida, (c) forma
 * `{error, next_step}`, (d) permiso declarado, (e) requiresConfirmation +
 * preview con sujeto humano en writes, con re-verificación en el handler.
 * La recepción preserva la guarda PO_VARIANT_001 del servicio dueño.
 */
describe('purchasing.tools · O-33..O-36 compras', () => {
  const CONTEXT = { store_id: 7, organization_id: 3, user_id: 11, roles: [] };

  function buildTools(overrides: {
    purchaseOrdersService?: Record<string, any>;
    suppliersService?: Record<string, any>;
  } = {}) {
    const deps = {
      purchaseOrdersService: {
        findAll: jest.fn(),
        findOne: jest.fn(),
        getReceptions: jest.fn(),
        getCostSummary: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        planDraftEdit: jest.fn(),
        applyDraftEdit: jest.fn(),
        approve: jest.fn(),
        cancel: jest.fn(),
        receive: jest.fn(),
        previewApproval: jest.fn().mockResolvedValue({ held: null, will_request: false }),
        previewPaymentApproval: jest
          .fn()
          .mockResolvedValue({ held: null, will_request: false }),
        ...overrides.purchaseOrdersService,
      } as any,
      suppliersService: {
        findOne: jest.fn(),
        ...overrides.suppliersService,
      } as any,
    } satisfies PurchasingToolDeps;
    return { deps, tools: createPurchasingTools(deps) };
  }

  function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
    const tool = tools.find((t) => t.name === name);
    if (!tool?.handler) throw new Error(`${name} sin handler`);
    return tool;
  }

  const PO_ROW = {
    id: 501,
    order_number: 'OC-2026-0501',
    supplier_id: 21,
    suppliers: { name: 'Distribuidora Andina' },
    location: { name: 'Bodega central' },
    status: 'approved',
    payment_status: 'partial',
    subtotal_amount: '1000000',
    tax_amount: '190000',
    total_amount: '1190000',
    order_date: '2026-09-18T00:00:00.000Z',
    expected_date: '2026-09-25T00:00:00.000Z',
    next_payment_date: '2026-10-02',
    purchase_order_items: [
      {
        id: 9001,
        product_id: 9,
        products: { name: 'Café 500g', sku: 'CAFE-500' },
        product_variant_id: null,
        product_variants: null,
        quantity_ordered: 100,
        quantity_received: 40,
        unit_cost: '10000',
      },
    ],
  };

  describe('contrato de familia', () => {
    it('declara version 1 en las cuatro tools', () => {
      const { tools } = buildTools();
      for (const name of [
        'list_purchase_orders',
        'get_purchase_order',
        'manage_purchase_orders',
        'approve_receive_purchase_order',
      ]) {
        expect(getTool(tools, name).version).toBe('1');
      }
    });

    it('reads readOnly con permiso de lectura; writes con confirmación', () => {
      const { tools } = buildTools();
      for (const name of ['list_purchase_orders', 'get_purchase_order']) {
        const tool = getTool(tools, name);
        expect(tool.readOnly).toBe(true);
        expect(tool.requiresConfirmation).toBeUndefined();
        expect(tool.requiredPermissions).toEqual([
          'store:orders:purchase_orders:read',
        ]);
      }
      const manage = getTool(tools, 'manage_purchase_orders');
      expect(manage.requiresConfirmation).toBe(true);
      expect(typeof manage.preview).toBe('function');
      expect(manage.requiredPermissions).toEqual([
        'store:orders:purchase_orders:create',
        'store:orders:purchase_orders:update',
        'store:orders:purchase_orders:cancel',
      ]);
      const approveReceive = getTool(tools, 'approve_receive_purchase_order');
      expect(approveReceive.requiresConfirmation).toBe(true);
      expect(typeof approveReceive.preview).toBe('function');
      expect(approveReceive.requiredPermissions).toEqual([
        'store:orders:purchase_orders:approve',
        'store:orders:purchase_orders:receive',
      ]);
    });
  });

  describe('list_purchase_orders (O-33)', () => {
    it('happy: filas compactas con paginación', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findAll: jest.fn().mockResolvedValue({
            data: [PO_ROW],
            meta: { total: 1, page: 1, limit: 10, total_pages: 1 },
          }),
        },
      });
      const tool = getTool(tools, 'list_purchase_orders');
      const answer = JSON.parse(
        await tool.handler!({ status: 'approved' }, CONTEXT),
      );

      expect(answer).toEqual({
        resumen: '1 orden(es) de 1 en total',
        pagina: 1,
        paginas: 1,
        ordenes: [
          {
            purchase_order_id: 501,
            order_number: 'OC-2026-0501',
            supplier_id: 21,
            supplier: 'Distribuidora Andina',
            location: 'Bodega central',
            status: 'approved',
            payment_status: 'partial',
            subtotal: 1000000,
            tax: 190000,
            total: 1190000,
            order_date: '2026-09-18T00:00:00.000Z',
            expected_date: '2026-09-25T00:00:00.000Z',
            next_payment_date: '2026-10-02',
            lines_count: 1,
          },
        ],
      });
      expect(answer.ordenes).toHaveLength(1);
      expect(answer.ordenes[0]).toEqual(
        expect.objectContaining({
          purchase_order_id: 501,
          order_number: 'OC-2026-0501',
          supplier: 'Distribuidora Andina',
          status: 'approved',
          total: 1190000,
        }),
      );
    });

    it('dice el total real cuando hay más páginas', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findAll: jest.fn().mockResolvedValue({
            data: [PO_ROW],
            meta: { total: 25, page: 1, limit: 10, total_pages: 3 },
          }),
        },
      });
      const answer = JSON.parse(
        await getTool(tools, 'list_purchase_orders').handler!({}, CONTEXT),
      );

      expect(answer.total).toBe(25);
      expect(answer.has_more).toBe(true);
      expect(answer.aviso).toContain('page=2');
    });

    it('sad: status inválido no llama al servicio', async () => {
      const { tools, deps } = buildTools();
      const tool = getTool(tools, 'list_purchase_orders');
      const answer = JSON.parse(
        await tool.handler!({ status: 'enviada' }, CONTEXT),
      );

      expect(answer.error).toMatch(/inválido/);
      expect(deps.purchaseOrdersService.findAll).not.toHaveBeenCalled();
    });
  });

  describe('get_purchase_order (O-34)', () => {
    it('trae todas las líneas (recibir exige cada line_id) y con limit va por partes', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue({
            ...PO_ROW,
            purchase_order_items: Array.from({ length: 130 }, (_, i) => ({
              ...PO_ROW.purchase_order_items[0],
              id: 130 - i,
            })),
          }),
          getReceptions: jest.fn().mockResolvedValue([
            {
              id: 1,
              items: Array.from({ length: 101 }, () => ({
                purchase_order_item_id: 1,
                quantity_received: 1,
              })),
            },
          ]),
          getCostSummary: jest.fn().mockResolvedValue(null),
        },
      });
      const read = async (args: Record<string, any>) =>
        JSON.parse(
          await getTool(tools, 'get_purchase_order').handler!(
            { purchase_order_id: 501, ...args },
            CONTEXT,
          ),
        );

      const all = await read({});
      expect(all.orden.lineas).toHaveLength(130);
      expect(all.orden.has_more).toBeUndefined();
      expect(all.recepciones[0].items_omitidas).toBe(1);

      const rest = await read({ limit: 100, offset: 20 });
      expect(rest.orden.lineas[0].line_id).toBe(21);
      expect(rest.orden).toMatchObject({ lineas_total: 130, has_more: true });
    });

    it('happy: detalle + recepciones + costos en una respuesta', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue({
            ...PO_ROW,
            payment_terms: '30 días',
            notes: null,
            payment_schedules: [{ scheduled_date: '2026-10-02' }],
          }),
          getReceptions: jest.fn().mockResolvedValue([{ id: 1 }]),
          getCostSummary: jest.fn().mockResolvedValue({ total: 1190000 }),
        },
      });
      const tool = getTool(tools, 'get_purchase_order');
      const answer = JSON.parse(
        await tool.handler!({ purchase_order_id: 501 }, CONTEXT),
      );

      expect(answer).toEqual({
        orden: {
          purchase_order_id: 501,
          order_number: 'OC-2026-0501',
          supplier_id: 21,
          supplier: 'Distribuidora Andina',
          location: 'Bodega central',
          status: 'approved',
          payment_status: 'partial',
          subtotal: 1000000,
          tax: 190000,
          total: 1190000,
          order_date: '2026-09-18T00:00:00.000Z',
          expected_date: '2026-09-25T00:00:00.000Z',
          next_payment_date: '2026-10-02',
          lines_count: 1,
          payment_terms: '30 días',
          notes: null,
          lineas: [
            {
              line_id: 9001,
              product_id: 9,
              product: 'Café 500g',
              sku: 'CAFE-500',
              variant_id: null,
              variant: null,
              ordered: 100,
              received: 40,
              pending: 60,
              unit_cost: 10000,
              taxes: [],
              tax_amount: 0,
              notes: null,
            },
          ],
          calendario_pagos: [{ scheduled_date: '2026-10-02' }],
        },
        recepciones: [{ id: 1 }],
        resumen_costos: { total: 1190000 },
      });
      expect(answer.orden.order_number).toBe('OC-2026-0501');
      expect(answer.orden.lineas[0]).toEqual(
        expect.objectContaining({
          line_id: 9001,
          product: 'Café 500g',
          ordered: 100,
          received: 40,
          pending: 60,
        }),
      );
      expect(answer.recepciones).toHaveLength(1);
      expect(answer.resumen_costos).toEqual({ total: 1190000 });
    });

    it('sad: OC inexistente responde {error, next_step}', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest
            .fn()
            .mockRejectedValue(
              new VendixHttpException(
                ErrorCodes.PO_FIND_001,
                'La orden de compra 999 no existe.',
              ),
            ),
          getReceptions: jest.fn().mockResolvedValue(null),
          getCostSummary: jest.fn().mockResolvedValue(null),
        },
      });
      const tool = getTool(tools, 'get_purchase_order');
      const answer = JSON.parse(
        await tool.handler!({ purchase_order_id: 999 }, CONTEXT),
      );

      expect(answer.error).toMatch(/999/);
      expect(answer.next_step).toMatch(/list_purchase_orders/);
    });
  });

  describe('manage_purchase_orders (O-35)', () => {
    it('preview create nombra proveedor humano y estimado', async () => {
      const { tools } = buildTools({
        suppliersService: {
          findOne: jest
            .fn()
            .mockResolvedValue({ id: 21, name: 'Distribuidora Andina' }),
        },
      });
      const tool = getTool(tools, 'manage_purchase_orders');
      const preview = await tool.preview!(
        {
          action: 'create',
          supplier_id: 21,
          location_id: 4,
          items: [{ product_id: 9, quantity: 100, unit_price: 10000 }],
        },
        CONTEXT,
      );

      expect(preview).toEqual({
        status: 'ok',
        target: 'Nueva OC — Distribuidora Andina',
        changes: [
          {
            field: 'supplier',
            label: 'Proveedor',
            from: null,
            to: 'Distribuidora Andina',
          },
          {
            field: 'items',
            label: 'Líneas',
            from: null,
            to: '1 línea(s), estimado $1000000',
          },
          {
            field: 'status',
            label: 'Estado inicial',
            from: null,
            to: 'draft (la aprobación es un acto aparte)',
          },
        ],
        domain: 'purchasing',
      });
      expect(preview.status).toBe('ok');
      expect(preview.target).toBe('Nueva OC — Distribuidora Andina');
    });

    it('preview cancel sobre recibida aborta sin token', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest
            .fn()
            .mockResolvedValue({ ...PO_ROW, status: 'received' }),
        },
      });
      const tool = getTool(tools, 'manage_purchase_orders');
      const preview = await tool.preview!(
        { action: 'cancel', purchase_order_id: 501 },
        CONTEXT,
      );

      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/received/);
    });

    it('preview update sobre no-borrador aborta sin token', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
        },
      });
      const tool = getTool(tools, 'manage_purchase_orders');
      const preview = await tool.preview!(
        { action: 'update', purchase_order_id: 501 },
        CONTEXT,
      );

      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/borrador/);
    });

    it('handler create valida DTO real y delega en el servicio dueño', async () => {
      const { tools, deps } = buildTools({
        purchaseOrdersService: {
          create: jest.fn().mockResolvedValue({
            id: 502,
            order_number: 'OC-2026-0502',
            status: 'draft',
          }),
        },
        suppliersService: {
          findOne: jest
            .fn()
            .mockResolvedValue({ id: 21, name: 'Distribuidora Andina' }),
        },
      });
      const tool = getTool(tools, 'manage_purchase_orders');
      const answer = JSON.parse(
        await tool.handler!(
          {
            action: 'create',
            supplier_id: 21,
            location_id: 4,
            items: [{ product_id: 9, quantity: 100, unit_price: 10000 }],
          },
          CONTEXT,
        ),
      );

      expect(answer.purchase_order_id).toBe(502);
      expect(answer.siguiente_paso).toMatch(/approve_receive_purchase_order/);
      expect(deps.purchaseOrdersService.create).toHaveBeenCalledWith(
        expect.objectContaining({ supplier_id: 21, location_id: 4 }),
      );
    });

    describe('D1 · editar los productos de un borrador', () => {
      const DRAFT = { ...PO_ROW, status: 'draft' };
      const PLAN = {
        order_number: 'OC-2026-0501',
        status: 'draft',
        supplier: 'Distribuidora Andina',
        header: [],
        lines: [
          {
            kind: 'update',
            line_id: 9001,
            product_id: 9,
            name: 'Arroz 500g',
            before: { quantity: 20, unit_cost: 3000 },
            after: { quantity: 50, unit_cost: 3000 },
          },
          {
            kind: 'add',
            line_id: null,
            product_id: 12,
            name: 'Aceite 1L',
            before: null,
            after: { quantity: 10, unit_cost: 9000 },
          },
        ],
        skipped: [],
        total_before: 60000,
        total_after: 240000,
        warnings: [],
        problem: null,
      };
      const ARGS = {
        action: 'update',
        purchase_order_id: 501,
        items: [
          { product_id: 9, quantity: 50 },
          { product_id: 12, quantity: 10, unit_price: 9000 },
        ],
      };

      it('la tarjeta muestra cada producto con su antes y después, y el total', async () => {
        const { tools, deps } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            planDraftEdit: jest.fn().mockResolvedValue(PLAN),
          },
        });
        const preview = await getTool(tools, 'manage_purchase_orders').preview!(
          ARGS,
          CONTEXT,
        );

        expect(preview.status).toBe('ok');
        expect(
          preview.changes.map(({ label, from, to }) => [label, from, to]),
        ).toEqual([
          ['Arroz 500g', '20 × $3.000', '50 × $3.000'],
          ['Aceite 1L', null, '10 × $9.000 · sin impuestos'],
          ['Total de la orden', '$60.000', '$240.000'],
        ]);
        expect(deps.purchaseOrdersService.planDraftEdit).toHaveBeenCalledWith(
          501,
          expect.objectContaining({
            items: [
              expect.objectContaining({ product_id: 9, quantity: 50 }),
              expect.objectContaining({ product_id: 12, unit_price: 9000 }),
            ],
          }),
        );
      });

      it('la tarjeta muestra descuento, impuestos, nota y estado de pago', async () => {
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            planDraftEdit: jest.fn().mockResolvedValue({
              ...PLAN,
              lines: [
                {
                  ...PLAN.lines[0],
                  before: {
                    quantity: 10,
                    unit_cost: 900,
                    discount: { list_cost: 1000, percentage: 10 },
                    taxes: ['IVA 19 %', 'IBUA $400/u'],
                    notes: null,
                  },
                  after: { quantity: 10, unit_cost: 1000, taxes: [], notes: 'urgente' },
                },
              ],
              payment: { paid: 60000, status_before: 'paid', status_after: 'partial' },
            }),
          },
        });
        const preview = await getTool(tools, 'manage_purchase_orders').preview!(ARGS, CONTEXT);
        expect(preview.changes.map(({ label, from, to }) => [label, from, to])).toEqual([
          [
            'Arroz 500g',
            '10 × $1.000 − 10 % = $900 · IVA 19 % + IBUA $400/u · sin nota',
            '10 × $1.000 · sin impuestos · nota «urgente»',
          ],
          ['Total de la orden', '$60.000', '$240.000'],
          ['Estado de pago (pagado $60.000)', 'Pagada', 'Pago parcial'],
        ]);
      });

      it('la tarjeta dice que el descuento general se conserva', async () => {
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            planDraftEdit: jest.fn().mockResolvedValue({ ...PLAN, general_discount: 5000 }),
          },
        });
        const preview = await getTool(tools, 'manage_purchase_orders').preview!(ARGS, CONTEXT);
        expect(preview.changes).toContainEqual({
          field: 'general_discount',
          label: 'Descuento general',
          from: '$5.000',
          to: '$5.000, repartido entre todos los productos',
        });
      });

      it('la relectura trae descuento, impuestos y nota de cada línea', async () => {
        const saved = {
          ...DRAFT,
          purchase_order_items: [
            {
              ...DRAFT.purchase_order_items[0],
              quantity_ordered: 10,
              unit_cost: '900',
              unit_price_net: '900',
              discount_amount: '1000',
              discount_percentage: '10',
              tax_amount: '1710',
              notes: 'urgente',
              purchase_order_item_taxes: [
                { tax_type: 'iva', calc_mode: 'percent', tax_rate: '19', tax_amount: '1710' },
              ],
            },
          ],
        };
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValueOnce(DRAFT).mockResolvedValueOnce(saved),
            applyDraftEdit: jest.fn().mockResolvedValue(PLAN),
          },
        });
        const answer = JSON.parse(
          await getTool(tools, 'manage_purchase_orders').handler!(ARGS, CONTEXT),
        );
        expect(answer.quedo.lineas[0]).toMatchObject({
          unit_cost: 900,
          unit_cost_before_discount: 1000,
          discount_percentage: 10,
          taxes: ['IVA 19 %'],
          tax_amount: 1710,
          notes: 'urgente',
        });
      });

      it('lo dudoso se dice en la tarjeta y no impide aprobar el resto', async () => {
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            planDraftEdit: jest.fn().mockResolvedValue({
              ...PLAN,
              skipped: [{ item: 'Queso', reason: 'tiene variantes: di cuál' }],
            }),
          },
        });
        const preview = await getTool(tools, 'manage_purchase_orders').preview!(
          ARGS,
          CONTEXT,
        );
        expect(preview.status).toBe('warning');
        expect(preview.message).toContain('Queso (tiene variantes: di cuál)');
        expect(preview.changes).toHaveLength(3);
      });

      it('sin nada que cambiar no pide aprobación', async () => {
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            planDraftEdit: jest
              .fn()
              .mockResolvedValue({ ...PLAN, problem: 'No hay nada que cambiar.' }),
          },
        });
        const preview = await getTool(tools, 'manage_purchase_orders').preview!(
          ARGS,
          CONTEXT,
        );
        expect(preview.status).toBe('error');
      });

      it('al aplicar envía los productos y responde con la orden leída de nuevo', async () => {
        const saved = {
          ...DRAFT,
          total_amount: '240000',
          purchase_order_items: [
            { ...DRAFT.purchase_order_items[0], quantity_ordered: 50, quantity_received: 0 },
          ],
        };
        const { tools, deps } = buildTools({
          purchaseOrdersService: {
            findOne: jest
              .fn()
              .mockResolvedValueOnce(DRAFT)
              .mockResolvedValueOnce(saved),
            applyDraftEdit: jest.fn().mockResolvedValue(PLAN),
          },
        });
        const answer = JSON.parse(
          await getTool(tools, 'manage_purchase_orders').handler!(ARGS, CONTEXT),
        );

        expect(deps.purchaseOrdersService.applyDraftEdit).toHaveBeenCalledWith(
          501,
          expect.objectContaining({
            items: expect.arrayContaining([
              expect.objectContaining({ product_id: 9, quantity: 50 }),
            ]),
          }),
        );
        expect(deps.purchaseOrdersService.update).not.toHaveBeenCalled();
        expect(answer.verificado).toBe(true);
        expect(answer.quedo.total).toBe(240000);
        expect(answer.quedo.lineas[0].ordered).toBe(50);
      });

      it('si la relectura falla lo dice, sin invitar a repetir el cambio', async () => {
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest
              .fn()
              .mockResolvedValueOnce(DRAFT)
              .mockRejectedValueOnce(new Error('timeout')),
            applyDraftEdit: jest.fn().mockResolvedValue(PLAN),
          },
        });
        const answer = JSON.parse(
          await getTool(tools, 'manage_purchase_orders').handler!(ARGS, CONTEXT),
        );
        expect(answer.error).toBeUndefined();
        expect(answer.verificado).toBe(false);
        expect(answer.nota).toMatch(/No lo repitas/);
      });
    });

    it('preview create rechaza antes de aprobar: sin costo o proveedor inexistente', async () => {
      const { tools } = buildTools({
        suppliersService: { findOne: jest.fn().mockRejectedValue(new Error('404')) },
      });
      const tool = getTool(tools, 'manage_purchase_orders');
      const base = { action: 'create', supplier_id: 21, location_id: 4 };
      const noPrice = await tool.preview!(
        { ...base, items: [{ product_id: 9, quantity: 1 }] },
        CONTEXT,
      );
      expect(noPrice.status).toBe('error');
      expect(noPrice.message).toMatch(/unit_price/);
      const noSupplier = await tool.preview!(
        { ...base, items: [{ product_id: 9, quantity: 1, unit_price: 10 }] },
        CONTEXT,
      );
      expect(noSupplier.status).toBe('error');
      expect(noSupplier.message).toMatch(/find_supplier/);
    });

    it('preview cancel con mercancía recibida en parte no pide aprobación', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue({ ...PO_ROW, status: 'partial' }),
        },
      });
      const preview = await getTool(tools, 'manage_purchase_orders').preview!(
        { action: 'cancel', purchase_order_id: 501 },
        CONTEXT,
      );
      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/devolución a proveedor/);
    });

    it('handler cancel re-verifica: si ya se recibió, no cancela', async () => {
      const { tools, deps } = buildTools({
        purchaseOrdersService: {
          findOne: jest
            .fn()
            .mockResolvedValue({ ...PO_ROW, status: 'received' }),
          cancel: jest.fn(),
        },
      });
      const tool = getTool(tools, 'manage_purchase_orders');
      const answer = JSON.parse(
        await tool.handler!(
          { action: 'cancel', purchase_order_id: 501 },
          CONTEXT,
        ),
      );

      expect(answer.error).toMatch(/received/);
      expect(deps.purchaseOrdersService.cancel).not.toHaveBeenCalled();
    });
  });

  describe('approve_receive_purchase_order (O-36)', () => {
    const DRAFT = { ...PO_ROW, status: 'draft' };

    it('preview approve nombra la OC humana', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(DRAFT),
        },
      });
      const tool = getTool(tools, 'approve_receive_purchase_order');
      const preview = await tool.preview!(
        { purchase_order_id: 501, action: 'approve' },
        CONTEXT,
      );

      expect(preview.status).toBe('ok');
      expect(preview.target).toBe('OC OC-2026-0501 — Distribuidora Andina');
      expect(preview.changes).toContainEqual(
        expect.objectContaining({ from: 'draft', to: 'approved' }),
      );
    });

    it('preview receive detalla líneas con pendientes y advierte stock real', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
        },
      });
      const tool = getTool(tools, 'approve_receive_purchase_order');
      const preview = await tool.preview!(
        {
          purchase_order_id: 501,
          action: 'receive',
          items: [{ id: 9001, quantity_received: 60 }],
        },
        CONTEXT,
      );

      expect(preview).toEqual({
        status: 'warning',
        target: 'OC OC-2026-0501 — Distribuidora Andina',
        changes: [
          {
            field: 'reception',
            label: 'Recepción',
            from: null,
            to: 'Café 500g: 60u (pendiente 60)',
          },
        ],
        message:
          'La recepción mueve stock real a la bodega y recalcula costos. Una línea sin variante sobre un producto con variantes rechaza la recepción: cancela la orden y créala con la variante.',
        domain: 'purchasing',
      });
      expect(preview.status).toBe('warning');
      expect(JSON.stringify(preview.changes)).toMatch(/pendiente 60/);
      expect(preview.message).toMatch(/sin variante/);
    });

    it('preview receive sobre borrador aborta sin token', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(DRAFT),
        },
      });
      const tool = getTool(tools, 'approve_receive_purchase_order');
      const preview = await tool.preview!(
        {
          purchase_order_id: 501,
          action: 'receive',
          items: [{ id: 9001, quantity_received: 10 }],
        },
        CONTEXT,
      );

      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/draft/);
    });

    it('handler receive happy delega con DTO validado', async () => {
      const { tools, deps } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
          receive: jest
            .fn()
            .mockResolvedValue({ ...PO_ROW, status: 'received' }),
        },
      });
      const tool = getTool(tools, 'approve_receive_purchase_order');
      const answer = JSON.parse(
        await tool.handler!(
          {
            purchase_order_id: 501,
            action: 'receive',
            items: [{ id: 9001, quantity_received: 60 }],
          },
          CONTEXT,
        ),
      );

      expect(answer.status).toBe('received');
      expect(deps.purchaseOrdersService.receive).toHaveBeenCalledWith(
        501,
        expect.objectContaining({
          items: [
            expect.objectContaining({ id: 9001, quantity_received: 60 }),
          ],
        }),
      );
    });

    it('handler receive preserva PO_VARIANT_001 con escape hatch a cancel', async () => {
      const { tools, deps } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
          receive: jest.fn().mockRejectedValue(
            new VendixHttpException(
              ErrorCodes.PO_VARIANT_001,
              'La línea 9001 no indica variante y "Café 500g" maneja 3.',
            ),
          ),
        },
      });
      const tool = getTool(tools, 'approve_receive_purchase_order');
      const answer = JSON.parse(
        await tool.handler!(
          {
            purchase_order_id: 501,
            action: 'receive',
            items: [{ id: 9001, quantity_received: 60 }],
          },
          CONTEXT,
        ),
      );

      expect(deps.purchaseOrdersService.receive).toHaveBeenCalled();
      expect(answer.code).toBe('PO_VARIANT_001');
      expect(answer.error).toMatch(/variante/);
      expect(answer.next_step).toMatch(/manage_purchase_orders \(cancel\)/);
    });

    it('handler approve_and_receive aprueba y luego recibe en secuencia', async () => {
      const { tools, deps } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(DRAFT),
          approve: jest
            .fn()
            .mockResolvedValue({ ...PO_ROW, status: 'approved' }),
          receive: jest
            .fn()
            .mockResolvedValue({ ...PO_ROW, status: 'partial' }),
        },
      });
      const tool = getTool(tools, 'approve_receive_purchase_order');
      const answer = JSON.parse(
        await tool.handler!(
          {
            purchase_order_id: 501,
            action: 'approve_and_receive',
            items: [{ id: 9001, quantity_received: 10 }],
          },
          CONTEXT,
        ),
      );

      expect(deps.purchaseOrdersService.approve).toHaveBeenCalledWith(501);
      expect(deps.purchaseOrdersService.receive).toHaveBeenCalledWith(
        501,
        expect.anything(),
      );
      expect(answer.status).toBe('partial');
    });
  });

  describe('compras gobernadas por un flujo de aprobación', () => {
    const DRAFT = { ...PO_ROW, status: 'draft' };
    const pendingError = () =>
      new VendixHttpException(
        ErrorCodes.WORKFLOW_APPROVAL_PENDING,
        'Pendiente de aprobación (Compras): solicitud C-1.',
      );
    const PAY = {
      purchase_order_id: 501,
      amount: 100,
      payment_date: '2026-09-29',
      payment_method: 'transferencia',
    };
    const RECEIVE = { items: [{ id: 1, quantity_received: 2 }] };
    const CASES: Array<[string, string, Record<string, any>, string, string]> = [
      [
        'aprobar',
        'approve_receive_purchase_order',
        { purchase_order_id: 501, action: 'approve' },
        'previewApproval',
        'approve',
      ],
      [
        'aprobar y recibir',
        'approve_receive_purchase_order',
        { purchase_order_id: 501, action: 'approve_and_receive', ...RECEIVE },
        'previewApproval',
        'approve',
      ],
      ['pagar', 'record_po_payment', PAY, 'previewPaymentApproval', 'registerPayment'],
    ];

    it.each(CASES)('%s: la tarjeta avisa antes', async (_name, name, args, peek) => {
      const build = (approval: unknown) =>
        buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            getPayments: jest.fn().mockResolvedValue([]),
            [peek]: jest.fn().mockResolvedValue(approval),
          },
        }).tools;
      const asks = await getTool(build({ held: null, will_request: true }), name).preview!(
        args,
        CONTEXT,
      );
      expect(asks.status).toBe('warning');
      expect(asks.target).toContain('Pedir aprobación');
      expect(asks.changes).toEqual([
        expect.objectContaining({ field: 'approval_request', to: 'enviada' }),
      ]);
      const held = await getTool(
        build({ held: 'Pendiente de aprobación: solicitud C-1.', will_request: false }),
        name,
      ).preview!(args, CONTEXT);
      expect(held.status).toBe('error');
      expect(held.message).toContain('C-1');
    });

    it.each(CASES)(
      '%s: la solicitud enviada no se responde como error',
      async (_name, name, args, _peek, method) => {
        const receive = jest.fn();
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            getPayments: jest.fn().mockResolvedValue([]),
            receive,
            [method]: jest.fn().mockRejectedValue(pendingError()),
          },
        });
        const answer = JSON.parse(await getTool(tools, name).handler!(args, CONTEXT));
        expect(answer.error).toBeUndefined();
        expect(answer.resumen).toContain('Solicitud de aprobación enviada');
        expect(answer.detalle).toContain('C-1');
        expect(receive).not.toHaveBeenCalled();
      },
    );

    it.each(CASES)(
      '%s: una aprobación ya usada no se anuncia como solicitud enviada',
      async (_name, name, args, _peek, method) => {
        const { tools } = buildTools({
          purchaseOrdersService: {
            findOne: jest.fn().mockResolvedValue(DRAFT),
            getPayments: jest.fn().mockResolvedValue([]),
            [method]: jest
              .fn()
              .mockRejectedValue(new VendixHttpException(ErrorCodes.WORKFLOW_APPROVAL_USED)),
          },
        });
        const answer = JSON.parse(await getTool(tools, name).handler!(args, CONTEXT));
        expect(answer.error).toMatch(/ya se usó/);
        expect(answer.resumen).toBeUndefined();
      },
    );

    it('una solicitud rechazada sí es un error', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(DRAFT),
          approve: jest
            .fn()
            .mockRejectedValue(new VendixHttpException(ErrorCodes.WORKFLOW_APPROVAL_REJECTED)),
        },
      });
      const answer = JSON.parse(
        await getTool(tools, 'approve_receive_purchase_order').handler!(
          { purchase_order_id: 501, action: 'approve' },
          CONTEXT,
        ),
      );
      expect(answer.error).toMatch(/rechazada/);
    });
  });

  describe('record_po_payment (O-37)', () => {
    const PAYMENT_ARGS = {
      purchase_order_id: 501,
      amount: 400000,
      payment_date: '2026-09-29',
      payment_method: 'transferencia',
      reference: 'TR-8821',
    };

    function paymentTools(prior: any[] = [{ amount: '790000' }]) {
      return buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
          getPayments: jest.fn().mockResolvedValue(prior),
          registerPayment: jest.fn().mockResolvedValue({
            id: 77,
            payment_status: 'paid',
          }),
        },
      });
    }

    it('contrato: version 1, confirmación, preview y permiso de pago', () => {
      const { tools } = buildTools();
      const tool = getTool(tools, 'record_po_payment');
      expect(tool.version).toBe('1');
      expect(tool.requiresConfirmation).toBe(true);
      expect(typeof tool.preview).toBe('function');
      expect(tool.requiredPermissions).toEqual([
        'store:orders:purchase_orders:pay',
      ]);
    });

    it('preview muestra pagado, saldo y saldo después', async () => {
      const { tools } = paymentTools();
      const tool = getTool(tools, 'record_po_payment');
      const preview = await tool.preview!(PAYMENT_ARGS, CONTEXT);

      expect(preview).toEqual({
        status: 'ok',
        target: 'OC OC-2026-0501 — Distribuidora Andina — pago de $400000',
        changes: [
          {
            field: 'payment',
            label: 'Pago',
            from: 'pagado $790000 de $1190000',
            to: '+$400000 (transferencia, 2026-09-29)',
          },
          {
            field: 'balance',
            label: 'Saldo después',
            from: '$400000',
            to: '$0',
          },
        ],
        domain: 'purchasing',
      });
    });

    it('preview frena el sobrepago sin token ni llamado', async () => {
      const registerPayment = jest.fn();
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
          getPayments: jest.fn().mockResolvedValue([{ amount: '790000' }]),
          registerPayment,
        },
      });
      const tool = getTool(tools, 'record_po_payment');
      const preview = await tool.preview!(
        { ...PAYMENT_ARGS, amount: 400001 },
        CONTEXT,
      );

      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/excede el saldo pendiente/);
      expect(registerPayment).not.toHaveBeenCalled();
    });

    it('preview rechaza monto cero (piso del DTO) sin leer la orden', async () => {
      const findOne = jest.fn();
      const { tools } = buildTools({
        purchaseOrdersService: { findOne },
      });
      const tool = getTool(tools, 'record_po_payment');
      const preview = await tool.preview!(
        { ...PAYMENT_ARGS, amount: 0 },
        CONTEXT,
      );

      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/validación/);
      expect(findOne).not.toHaveBeenCalled();
    });

    it('handler happy registra con DTO validado', async () => {
      const { tools, deps } = paymentTools();
      const tool = getTool(tools, 'record_po_payment');
      const answer = JSON.parse(
        await tool.handler!(PAYMENT_ARGS, CONTEXT),
      );

      expect(answer.payment_id).toBe(77);
      expect(answer.purchase_order_id).toBe(501);
      expect(deps.purchaseOrdersService.registerPayment).toHaveBeenCalledWith(
        501,
        expect.objectContaining({
          amount: 400000,
          payment_method: 'transferencia',
        }),
      );
    });

    it('handler re-verifica: si otro pago entró, no duplica', async () => {
      const registerPayment = jest.fn();
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
          getPayments: jest
            .fn()
            .mockResolvedValue([{ amount: '1190000' }]),
          registerPayment,
        },
      });
      const tool = getTool(tools, 'record_po_payment');
      const answer = JSON.parse(
        await tool.handler!(PAYMENT_ARGS, CONTEXT),
      );

      expect(answer.error).toMatch(/otro pago entró/);
      expect(answer.next_step).toMatch(/get_purchase_order/);
      expect(registerPayment).not.toHaveBeenCalled();
    });

    it('handler traduce el fallo del dominio a {error, next_step}', async () => {
      const { tools } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn().mockResolvedValue(PO_ROW),
          getPayments: jest.fn().mockResolvedValue([]),
          registerPayment: jest
            .fn()
            .mockRejectedValue(new Error('CxP bloqueada')),
        },
      });
      const tool = getTool(tools, 'record_po_payment');
      const answer = JSON.parse(
        await tool.handler!(PAYMENT_ARGS, CONTEXT),
      );

      expect(answer.error).toMatch(/CxP bloqueada/);
      expect(answer.next_step).toMatch(/get_purchase_order/);
    });
  });

  describe('compra sin impuesto confirmado', () => {
    const line = (id: number, name: string, tax_rate: number | null, taxes: any[] = []) => ({
      ...PO_ROW.purchase_order_items[0],
      id,
      products: { name },
      quantity_received: 0,
      tax_rate,
      purchase_order_item_taxes: taxes,
    });
    const setup = (status: string, lines: any[]) => {
      const { tools, deps } = buildTools({
        purchaseOrdersService: {
          findOne: jest.fn(async () => ({
            ...PO_ROW,
            status,
            purchase_order_items: lines,
          })),
          receive: jest.fn(async () => ({ ...PO_ROW, status: 'received' })),
          confirmLineTaxes: jest.fn(),
        },
      });
      (deps as any).adjustmentsService = undefined;
      return {
        tool: getTool(tools, 'approve_receive_purchase_order'),
        service: deps.purchaseOrdersService as any,
      };
    };
    const ibua = [{ tax_type: 'ibua', calc_mode: 'fixed_per_unit', fixed_amount_per_unit: 400 }];
    const PENDING = [line(1, 'Gaseosa', null), line(2, 'Pan', 0), line(3, 'Jugo', null, ibua)];
    const items = [{ id: 1, quantity_received: 5 }];

    it.each([
      ['approve', 'draft'],
      ['approve_and_receive', 'draft'],
      ['receive', 'approved'],
    ])('%s se frena y pregunta, en la tarjeta y al aplicar', async (action, status) => {
      const { tool, service } = setup(status, PENDING);
      const args = { action, purchase_order_id: 501, items };
      const card = await tool.preview!(args, CONTEXT as any);
      expect(card.status).toBe('error');
      expect(card.message).toContain('Gaseosa');
      expect(card.message).not.toMatch(/Pan|Jugo/);
      const out = JSON.parse(await tool.handler!(args, CONTEXT as any));
      expect(out.error).toContain('sin impuesto confirmado');
      expect(service.approve).not.toHaveBeenCalled();
      expect(service.receive).not.toHaveBeenCalled();
    });

    it('si la persona confirma que no cobra impuesto, sigue y la tarjeta lo dice', async () => {
      const { tool, service } = setup('draft', PENDING);
      const args = { action: 'approve', purchase_order_id: 501, no_tax_confirmed: true };
      const card = await tool.preview!(args, CONTEXT as any);
      expect(card.status).toBe('warning');
      expect(card.message).toContain('Al aprobar confirmas que el proveedor no cobra impuesto por Gaseosa');
      await tool.handler!(args, CONTEXT as any);
      expect(service.confirmLineTaxes).toHaveBeenCalledWith(501, [{ line_id: 1, tax_rate: 0 }]);
      expect(service.approve).toHaveBeenCalledWith(501);
    });

    it('con los impuestos confirmados todo sigue igual', async () => {
      const { tool, service } = setup('draft', [line(2, 'Pan', 0), line(4, 'Té', 19)]);
      const args = { action: 'approve', purchase_order_id: 501 };
      expect((await tool.preview!(args, CONTEXT as any)).status).toBe('ok');
      await tool.handler!(args, CONTEXT as any);
      expect(service.confirmLineTaxes).not.toHaveBeenCalled();
      expect(service.approve).toHaveBeenCalledTimes(1);
    });

    it('con la orden recibida a medias no manda a cancelarla: no se puede', async () => {
      const { tool, service } = setup('partial', PENDING);
      const args = { action: 'receive', purchase_order_id: 501, items };
      const card = await tool.preview!(args, CONTEXT as any);
      const out = JSON.parse(await tool.handler!(args, CONTEXT as any));
      for (const text of [card.message, out.next_step]) {
        expect(text).toContain('otra orden de compra con su impuesto');
        expect(text).toContain('lo revisa el contador');
        expect(text).not.toContain('hay que cancelarla');
      }
      expect(service.receive).not.toHaveBeenCalled();
    });

    it('la tarjeta que solo pide aprobación también dice que no cobra impuesto', async () => {
      const { tool, service } = setup('draft', PENDING);
      service.previewApproval = jest.fn().mockResolvedValue({ will_request: true });
      const args = { action: 'approve', purchase_order_id: 501, no_tax_confirmed: true };
      const card = await tool.preview!(args, CONTEXT as any);
      expect(JSON.stringify(card)).toContain('el proveedor no cobra impuesto por Gaseosa');
    });

    it('al recibir solo cuenta lo que llega', async () => {
      const { tool } = setup('approved', PENDING);
      const card = await tool.preview!(
        { action: 'receive', purchase_order_id: 501, items: [{ id: 2, quantity_received: 5 }] },
        CONTEXT as any,
      );
      expect(card.message ?? '').not.toContain('sin impuesto confirmado');
    });
  });
});
