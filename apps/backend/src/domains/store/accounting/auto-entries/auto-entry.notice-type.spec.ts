import { AccountingEntryFailureService } from './accounting-entry-failure.service';
import { fitNoticeType } from './auto-entry.service';

/**
 * L7 — Como contador, quiero que el aviso de una llave larga (p. ej.
 * `payroll.approved.compensation_fund_expense.administrative`) conserve su
 * sufijo `.equivalent` / `.fallback`, para distinguir qué pasó con la cuenta.
 */
describe('fitNoticeType (L7)', () => {
  const LONG = 'payroll.approved.compensation_fund_expense.administrative';

  it('una llave larga conserva el sufijo .equivalent y cabe en 50 caracteres', () => {
    const out = fitNoticeType(LONG, '.equivalent');
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.endsWith('.equivalent')).toBe(true);
    expect(out).toContain('~');
  });

  it('dos llaves largas distintas con el mismo comienzo no colisionan', () => {
    const a = fitNoticeType(`${LONG}.a`, '.fallback');
    const b = fitNoticeType(`${LONG}.b`, '.fallback');
    expect(a).not.toBe(b);
    expect(a.endsWith('.fallback')).toBe(true);
  });

  it('un valor corto queda intacto', () => {
    expect(fitNoticeType('invoice.validated.iva', '.fallback')).toBe(
      'invoice.validated.iva.fallback',
    );
  });
});

/**
 * QUI-1242 — Como contador en la bandeja de Contabilidad, quiero ver una sola
 * vez el aviso de un mismo hecho aunque se repita. El formato recortado sin
 * hash nunca se publicó (los avisos con sufijo nacen con el hash en #1836), así
 * que no hay avisos viejos que emparejar. Lo que protege a los guardados es que
 * el valor de una llave larga no cambie entre versiones.
 */
describe('avisos de llave larga sin duplicar (QUI-1242)', () => {
  const LONG = 'payroll.approved.compensation_fund_expense.administrative';
  const STORED = 'payroll.approved.compensation_~41dcd49f.equivalent';

  it('el valor guardado de una llave larga es estable', () => {
    expect(fitNoticeType(LONG, '.equivalent')).toBe(STORED);
  });

  it('el mismo aviso repetido actualiza la fila abierta, no crea otra', async () => {
    const rows: any[] = [
      { id: 1, organization_id: 10, source_type: STORED, source_id: 25, resolved_at: null },
    ];
    const table = {
      findFirst: jest.fn(
        async ({ where }: any) =>
          rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null,
      ),
      update: jest.fn(async () => undefined),
      create: jest.fn(async ({ data }: any) => {
        rows.push({ id: rows.length + 1, resolved_at: null, ...data });
        return rows[rows.length - 1];
      }),
    };
    const service = new AccountingEntryFailureService(
      { withoutScope: () => ({ accounting_entry_failures: table }) } as any,
      { add: jest.fn() } as any,
    );
    await service.recordSkip({
      organization_id: 10,
      store_id: null,
      source_type: fitNoticeType(LONG, '.equivalent'),
      source_id: 25,
      cause: 'DETECTED_DEFAULT_EQUIVALENT',
      detail: 'se usa la cuenta equivalente',
    });
    expect(table.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 1 } }),
    );
    expect(rows).toHaveLength(1);
  });
});
