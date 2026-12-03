import { recordProductionOutput, type OutputWriter } from './production-order-outputs.util';

/**
 * QUI-1013 fase 2 — one dated row per delivery so plant reports split a
 * partial production between the periods where it happened.
 */
describe('recordProductionOutput', () => {
  let outputs: Array<Record<string, any>>;
  let outputLines: Array<Record<string, any>>;
  let existingOutputs: number;
  let orderLines: Array<Record<string, any>>;
  let tx: OutputWriter;

  beforeEach(() => {
    outputs = [];
    outputLines = [];
    existingOutputs = 0;
    orderLines = [];
    tx = {
      production_order_outputs: {
        count: jest.fn(async () => existingOutputs),
        create: jest.fn(async ({ data }) => {
          outputs.push(data);
          return { id: outputs.length };
        }),
      },
      production_order_output_lines: {
        createMany: jest.fn(async ({ data }) => {
          outputLines.push(...data);
          return { count: data.length };
        }),
      },
      production_order_lines: { findMany: jest.fn(async () => orderLines as any) },
    };
  });

  const order = {
    id: 5,
    store_id: 1,
    plant_id: 2,
    planned_qty: 100,
    planned_cost: 1000,
    produced_qty: null,
    actual_cost: null,
    produced_at: null,
  };
  const at = new Date('2026-12-05T15:00:00.000Z');

  it('records the delivery with its quantity, prorated standard cost, real cost and supplies', async () => {
    await recordProductionOutput(tx, order, {
      producedQty: 40,
      actualCost: 430,
      producedAt: at,
      consumptions: [
        { component_product_id: 7, consumed_qty: 2, cost_snapshot: { unit_cost: 10, total_cost: 20 } },
        { component_product_id: 7, consumed_qty: 1, cost_snapshot: { unit_cost: 10, total_cost: 10 } },
        { component_product_id: 8, consumed_qty: 0, cost_snapshot: null },
      ],
    });

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ store_id: 1, production_order_id: 5, plant_id: 2, produced_at: at });
    expect(Number(outputs[0].produced_qty)).toBe(40);
    expect(Number(outputs[0].standard_cost)).toBe(400);
    expect(Number(outputs[0].actual_cost)).toBe(430);
    // Same supply merged; zero consumption skipped.
    expect(outputLines).toHaveLength(1);
    expect(outputLines[0]).toMatchObject({ output_id: 1, plant_id: 2, component_product_id: 7, produced_at: at });
    expect(Number(outputLines[0].consumed_qty)).toBe(3);
    expect(Number(outputLines[0].total_cost)).toBe(30);
    // First delivery of an order with nothing produced: no carry-over lookup.
    expect(tx.production_order_outputs.count).not.toHaveBeenCalled();
  });

  it('leaves the standard cost empty when the order has no planned cost', async () => {
    await recordProductionOutput(tx, { ...order, planned_cost: null }, {
      producedQty: 10,
      actualCost: 50,
      consumptions: [],
    });
    expect(outputs[0].standard_cost).toBeNull();
    expect(tx.production_order_output_lines.createMany).not.toHaveBeenCalled();
  });

  it('carries over production made before the log, dated at its last produced_at', async () => {
    const november = new Date('2026-11-20T15:00:00.000Z');
    orderLines = [{ component_product_id: 7, consumed_qty: 4, total_cost: 40 }];
    await recordProductionOutput(
      tx,
      { ...order, produced_qty: 40, actual_cost: 430, produced_at: november },
      {
        producedQty: 60,
        actualCost: 640,
        producedAt: at,
        consumptions: [{ component_product_id: 7, consumed_qty: 6, cost_snapshot: { unit_cost: 10, total_cost: 60 } }],
      },
    );

    expect(outputs.map((o) => [Number(o.produced_qty), o.produced_at])).toEqual([
      [40, november],
      [60, at],
    ]);
    expect(Number(outputs[0].actual_cost)).toBe(430);
    expect(outputLines.map((l) => [l.output_id, Number(l.consumed_qty), l.produced_at])).toEqual([
      [1, 4, november],
      [2, 6, at],
    ]);
  });

  it('does not carry over again once the order already has deliveries', async () => {
    existingOutputs = 1;
    await recordProductionOutput(
      tx,
      { ...order, produced_qty: 40, actual_cost: 430, produced_at: new Date() },
      { producedQty: 60, actualCost: 640, consumptions: [] },
    );
    expect(outputs).toHaveLength(1);
    expect(Number(outputs[0].produced_qty)).toBe(60);
    expect(tx.production_order_lines.findMany).not.toHaveBeenCalled();
  });
});
