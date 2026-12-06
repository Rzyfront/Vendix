/**
 * QUI-1013 fase 2 — stand-in for the delivery log every `complete()` writes
 * (`production_order_outputs` + `production_order_output_lines`). Spread it into
 * a transaction double whose spec is not about the log itself.
 *
 * `count` answers 1 (the order already has deliveries) so the legacy carry-over
 * never adds reads that a spec does not expect.
 */
export function outputLogTx() {
  return {
    production_order_outputs: {
      count: jest.fn().mockResolvedValue(1),
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
    production_order_output_lines: {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
}
