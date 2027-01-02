import { shortOrderNumber } from './short-order-number.util';

describe('shortOrderNumber (QUI-1553)', () => {
  const cases: ReadonlyArray<[unknown, string]> = [
    ['POS-2026-0766', '0766'],
    ['POS-2026-12345', '12345'],
    ['EC-261229-0012', '0012'],
    ['TCM01-261229-0012', '0012'],
    ['MI-TIENDA-261229-0012', '0012'],
    ['ORD2612290766', '0766'],
    ['SVC-12', '12'],
    ['SVC-12-R', '12-R'],
    ['GR-12-2', '12-2'],
    // Sin una forma conocida se ve completo, nunca vacío.
    ['PEDIDO', 'PEDIDO'],
    [null, ''],
  ];

  for (const [code, expected] of cases) {
    it(`${code} → «${expected}»`, () => expect(shortOrderNumber(code)).toBe(expected));
  }
});
