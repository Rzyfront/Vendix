import { readFileSync } from 'fs';
import { join } from 'path';
import {
  PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE,
  hasQuantityDependentDiscount,
} from './partial-cancel-discount';

// Tres copias byte a byte (no hay paquete ejecutable compartido entre runtimes).
const REPO_ROOT = join(__dirname, '../../../../../../../..');
const COPIES = [
  { name: 'shared-types', path: 'libs/shared-types/partial-cancel-discount.ts' },
  {
    name: 'backend',
    path: 'apps/backend/src/domains/store/orders/order-flow/utils/partial-cancel-discount.ts',
  },
  {
    name: 'frontend',
    path: 'apps/frontend/src/app/shared/components/item-cancellation-modal/partial-cancel-discount.ts',
  },
];

describe('partial-cancel-discount (QUI-1333 r4 MINOR-1, contrato compartido front/back)', () => {
  it('las tres copias son idénticas byte a byte', () => {
    const [canonical, ...rest] = COPIES.map((c) => readFileSync(join(REPO_ROOT, c.path)));
    rest.forEach((buf, i) => {
      expect({ copy: COPIES[i + 1].name, equal: buf.equals(canonical) }).toEqual({
        copy: COPIES[i + 1].name,
        equal: true,
      });
    });
  });

  it('sin descuentos no bloquea', () => {
    expect(hasQuantityDependentDiscount({}, {})).toBe(false);
    expect(hasQuantityDependentDiscount(null, null)).toBe(false);
    expect(
      hasQuantityDependentDiscount({ discount_amount: '0.00' }, { discount_amount: 0, order_promotions: [] }),
    ).toBe(false);
  });

  it('un cupón o una promoción de $0 no bloquea (no mueve dinero)', () => {
    expect(
      hasQuantityDependentDiscount(
        { discount_amount: null },
        { discount_amount: '0.00', order_promotions: [{ discount_amount: '0.00' }, null] },
      ),
    ).toBe(false);
  });

  it('bloquea con cualquier descuento con dinero: línea, cabecera (cupón) o fila de promoción', () => {
    expect(hasQuantityDependentDiscount({ discount_amount: '4000.00' }, null)).toBe(true);
    expect(hasQuantityDependentDiscount({}, { discount_amount: '0.01' })).toBe(true);
    expect(
      hasQuantityDependentDiscount({}, { order_promotions: [{ discount_amount: 0 }, { discount_amount: 2500 }] }),
    ).toBe(true);
    // Decimal de Prisma (objeto con toString).
    expect(hasQuantityDependentDiscount({ discount_amount: { toString: () => '12.50' } }, null)).toBe(true);
  });

  it('valores no numéricos cuentan como 0', () => {
    expect(hasQuantityDependentDiscount({ discount_amount: 'abc' }, { discount_amount: 'NaN' })).toBe(false);
  });

  it('expone el mensaje del bloqueo', () => {
    expect(PARTIAL_CANCEL_PROMO_BLOCK_MESSAGE).toMatch(/la cancelación parcial no está disponible/);
  });
});
