import { Prisma } from '@prisma/client';
import { InvoiceCalculatorService } from '../services/invoice-calculator.service';
import {
  isOrphanedDraftTaxes,
  judgeDraftLineSnapshot,
} from './invoice-flow.service';

/**
 * B.1 (F-023/F-027) — puerta aritmética pre-numeración del borrador:
 * huérfano sin filas de impuesto y pre-fix con residuo se detectan en
 * lectura, antes de tomar consecutivo.
 *
 * Archivo NUEVO: prueba los helpers puros exportados, sin levantar Nest.
 */
describe('invoice-flow · puerta aritmética del borrador (B.1)', () => {
  const dec = (value: number | string): Prisma.Decimal =>
    new Prisma.Decimal(value);

  const taxRow = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    invoice_item_id: null,
    tax_rate_id: 7,
    tax_name: 'INC 8%',
    tax_rate: 8,
    tax_type: 'inc',
    is_inclusive: true,
    ...overrides,
  });

  const line = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: 1,
    quantity: 1,
    unit_price: 3000,
    discount_amount: 0,
    tax_amount: 222.22,
    total_amount: 3000,
    is_inclusive: true,
    price_unit_quantity: null,
    aiu_component: null,
    description: 'Plato',
    ...overrides,
  });

  describe('isOrphanedDraftTaxes (F-023)', () => {
    it('líneas + impuesto en cabecera + cero filas ⇒ huérfano', () => {
      expect(isOrphanedDraftTaxes([{}], [], dec(222.22))).toBe(true);
    });

    it('cabecera en cero ⇒ no huérfano (exenta)', () => {
      expect(isOrphanedDraftTaxes([{}], [], dec(0))).toBe(false);
    });

    it('con filas ⇒ no huérfano', () => {
      expect(isOrphanedDraftTaxes([{}], [{}], dec(222.22))).toBe(false);
    });

    it('sin líneas ⇒ no huérfano', () => {
      expect(isOrphanedDraftTaxes([], [], dec(222.22))).toBe(false);
    });
  });

  describe('judgeDraftLineSnapshot (F-027)', () => {
    it('post-fix $3.000/INC 8% (2777.78 + 222.22) ⇒ ok', () => {
      expect(judgeDraftLineSnapshot(line(), [taxRow()])).toEqual({
        kind: 'ok',
      });
    });

    it('pre-fix $3.000/INC 8% (2777.77 + 222.22 = 2999.99) ⇒ pre_fix_residual', () => {
      const judgment = judgeDraftLineSnapshot(
        line({ tax_amount: 222.22, total_amount: 2999.99 }),
        [taxRow()],
      );
      expect(judgment.kind).toBe('pre_fix_residual');
      if (judgment.kind === 'pre_fix_residual') {
        expect(judgment.kernel_base.toString()).toBe('2777.78');
        expect(judgment.snapshot_base.toString()).toBe('2777.77');
      }
    });

    it('borrador viejo un centavo corto (4 × $40.000 en 159999.99) ⇒ pre_fix_residual', () => {
      const judgment = judgeDraftLineSnapshot(
        line({
          quantity: 4,
          unit_price: 40000,
          tax_amount: 25546.21,
          total_amount: 159999.99,
        }),
        [taxRow({ tax_type: 'iva', tax_rate: 19, tax_amount: 25546.21 })],
      );
      expect(judgment.kind).toBe('pre_fix_residual');
      if (judgment.kind === 'pre_fix_residual') {
        expect(judgment.snapshot_quota.toString()).toBe('25546.21');
        expect(judgment.kernel_quota.toString()).toBe('25546.22');
      }
    });

    it('borrador guardado con el centavo en la cuota (160000.00) ⇒ ok', () => {
      expect(
        judgeDraftLineSnapshot(
          line({
            quantity: 4,
            unit_price: 40000,
            tax_amount: 25546.22,
            total_amount: 160000,
          }),
          [taxRow({ tax_type: 'iva', tax_rate: 19, tax_amount: 25546.22 })],
        ).kind,
      ).toBe('ok');
    });

    it('tarifa imposible (500 %) ⇒ unclosed_residual', () => {
      const judgment = judgeDraftLineSnapshot(
        line({ unit_price: 17, tax_amount: 14.15, total_amount: 16.98 }),
        [taxRow({ tax_rate: 500 })],
      );
      expect(judgment.kind).toBe('unclosed_residual');
    });

    it('línea exclusiva ⇒ skip (byte-idéntica antes/después del fix)', () => {
      expect(
        judgeDraftLineSnapshot(
          line({ is_inclusive: false, tax_amount: 570, total_amount: 3570 }),
          [taxRow({ tax_type: 'iva', tax_rate: 19, is_inclusive: false })],
        ).kind,
      ).toBe('skip');
    });

    it('línea AIU ⇒ skip (su base la fija el régimen)', () => {
      expect(
        judgeDraftLineSnapshot(line({ aiu_component: 'administracion' }), [
          taxRow(),
        ]).kind,
      ).toBe('skip');
    });

    it('desglose por línea usa sólo sus filas (invoice_item_id)', () => {
      const judgment = judgeDraftLineSnapshot(line({ id: 9 }), [
        taxRow({ invoice_item_id: 4 }),
        taxRow({ invoice_item_id: 9 }),
      ]);
      expect(judgment.kind).toBe('ok');
    });

    it('línea sin filas propias ni de cabecera ⇒ skip', () => {
      expect(
        judgeDraftLineSnapshot(line(), [
          taxRow({ invoice_item_id: 4 }),
        ]).kind,
      ).toBe('skip');
    });

    it('base fija esculpida (cuota de otra base) ⇒ skip, no falso bloqueo (F-076)', () => {
      // Cuota 38 = trunc(200 × 0.19) anclada a base 200, no a la línea (962):
      // el motor la exime del kernel y el gate debe esculpirla también.
      const judgment = judgeDraftLineSnapshot(
        line({ unit_price: 1000, tax_amount: 38, total_amount: 1000 }),
        [taxRow({ tax_rate: 19, tax_type: 'iva', tax_amount: 38 })],
      );
      expect(judgment.kind).toBe('skip');
    });

    it('línea normal con cuota consistente jamás se saltea (F-076)', () => {
      // Post-fix y pre-fix pasan el detector esculpido: su cuota SÍ deriva
      // de la base de la línea (trunc 222.22 en ambos).
      expect(judgeDraftLineSnapshot(line(), [taxRow()]).kind).toBe('ok');
      const pre = judgeDraftLineSnapshot(
        line({ tax_amount: 222.22, total_amount: 2999.99 }),
        [taxRow()],
      );
      expect(pre.kind).toBe('pre_fix_residual');
    });
  });

  /**
   * QUI-1490 — lo que el motor guarda, la puerta lo valida. El motor trunca el
   * valor de la línea; la puerta lo redondeaba y pedía un centavo de más.
   */
  describe('motor + puerta: cantidades con decimales y precio por N unidades', () => {
    const calculator = new InvoiceCalculatorService();
    const IVA = { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' };
    const INC = { tax_name: 'INC', tax_rate: 8, tax_type: 'inc' };
    const saveAndJudge = (
      quantity: number,
      unit_price: number,
      price_unit_quantity: number | null = null,
      taxes: Array<typeof IVA> = [IVA],
    ) => {
      const [saved] = calculator.calculate({
        items: [{ quantity, unit_price, price_unit_quantity, is_inclusive: true, taxes }],
      }).lines;
      const judgment = judgeDraftLineSnapshot(
        line({
          quantity: dec(quantity),
          unit_price: dec(unit_price),
          price_unit_quantity,
          tax_amount: dec(saved.tax_amount),
          total_amount: dec(saved.total_amount),
        }),
        saved.taxes.map((tax) =>
          taxRow({
            invoice_item_id: 1,
            tax_type: tax.tax_type,
            tax_rate: dec(tax.tax_rate),
            tax_amount: dec(tax.tax_amount),
          }),
        ),
      );
      return { saved, judgment };
    };

    it.each<[number, number, number | null, string, string]>([
      [1.3333, 45990, null, '61318.46', '51528.12'],
      [0.755, 12345, null, '9320.47', '7832.33'],
      [1, 20000, 3, '6666.66', '5602.24'],
    ])('%s × $%s (precio por %s) se guarda y se valida', (quantity, price, per, total, base) => {
      const { saved, judgment } = saveAndJudge(quantity, price, per);
      expect([saved.total_amount, saved.line_extension_amount]).toEqual([total, base]);
      expect(judgment).toEqual({ kind: 'ok' });
    });

    it('barrido de 3 y 4 decimales y de precio por 12: ninguna queda bloqueada', () => {
      const blocked: string[] = [];
      for (let i = 1; i <= 600; i += 1) {
        const cases: Array<[number, number, number | null]> = [
          [(i * 37) / 10_000, 10_000 + i * 70, null],
          [(i * 13) / 1_000, 12_345 + i * 7, null],
          [i % 9 || 9, 5_000 + i * 1_000, 12],
        ];
        for (const [quantity, price, per] of cases) {
          for (const taxes of [[IVA], [INC], [IVA, INC]]) {
            const { judgment } = saveAndJudge(quantity, price, per, taxes);
            if (judgment.kind !== 'ok') {
              blocked.push(`${quantity} x ${price} / ${per}: ${judgment.kind}`);
            }
          }
        }
      }
      expect(blocked).toEqual([]);
    });
  });

  /**
   * Forma base (incidente Pollo Arabe, store 105, INC 8 % incluido):
   * `createFromOrder` persistía `unit_price` = base YA despejada con
   * `is_inclusive = true`. El gate la leía como bruto, despejaba otra vez
   * (17129.63 → 15860.77) y dejaba las 18 facturas POS del día en borrador
   * con INVOICING_CALC_005. Casos de `line()`/`taxRow()` de arriba: no se
   * modifican, se suman.
   */
  describe('judgeDraftLineSnapshot · forma base (unit_price ya despejado)', () => {
    it('base 17129.63 + INC 1370.37 = 18500 marcada inclusiva ⇒ ok', () => {
      const judgment = judgeDraftLineSnapshot(
        line({
          unit_price: 17129.63,
          tax_amount: 1370.37,
          total_amount: 18500,
        }),
        [taxRow({ tax_amount: 1370.37 })],
      );
      expect(judgment).toEqual({ kind: 'ok' });
    });

    it('forma base con qty 3 y descuento: 3 × 17129.63 − 1000 = 50388.89 + 4031.11 ⇒ ok', () => {
      const judgment = judgeDraftLineSnapshot(
        line({
          quantity: 3,
          unit_price: 17129.63,
          discount_amount: 1000,
          tax_amount: 4031.11,
          total_amount: 54420,
        }),
        [taxRow({ tax_amount: 4031.11 })],
      );
      expect(judgment).toEqual({ kind: 'ok' });
    });

    it('forma base con descuento mal restado (total − impuesto ≠ neto) NO se exime', () => {
      // Mismo snapshot pero el total ignora el descuento: la igualdad falla
      // y el juicio vuelve al kernel.
      const judgment = judgeDraftLineSnapshot(
        line({
          quantity: 3,
          unit_price: 17129.63,
          discount_amount: 1000,
          tax_amount: 4031.11,
          total_amount: 55420,
        }),
        [taxRow({ tax_amount: 4031.11 })],
      );
      expect(judgment.kind).not.toBe('ok');
    });

    it('cuota 0 no se exime por forma base: gross == total pero sin evidencia ⇒ lo juzga el kernel', () => {
      // Dos filas inclusivas sin monto propio (el detector esculpido de
      // F-076 no tiene evidencia y no salta): `gross` = total − 0, pero con
      // cuota cero la igualdad NO prueba forma base.
      const judgment = judgeDraftLineSnapshot(
        line({ unit_price: 3000, tax_amount: 0, total_amount: 3000 }),
        [
          taxRow({ tax_rate_id: 7, tax_name: 'INC 4% A', tax_rate: 4 }),
          taxRow({ tax_rate_id: 8, tax_name: 'INC 4% B', tax_rate: 4 }),
        ],
      );
      expect(judgment.kind).toBe('pre_fix_residual');
    });

    it('bruto real inclusivo sigue igual: pre-fix 2999.99 se detecta', () => {
      const judgment = judgeDraftLineSnapshot(
        line({ tax_amount: 222.22, total_amount: 2999.99 }),
        [taxRow()],
      );
      expect(judgment.kind).toBe('pre_fix_residual');
    });
  });
});
