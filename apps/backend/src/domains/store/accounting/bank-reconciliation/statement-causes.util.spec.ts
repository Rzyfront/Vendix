import {
  AdjustmentDraft,
  CauseInput,
  conceptOf,
  explainLines,
  isAcquirer,
  namesBankCost,
  withoutNames,
} from './statement-causes.util';
import {
  ReconciliationSupport,
  StatementLine,
} from './statement-matching.util';

const line = (overrides: Partial<StatementLine> = {}): StatementLine => ({
  id: 1,
  date: '2026-11-10',
  description: 'MOVIMIENTO',
  amount: 100_000,
  type: 'credit',
  ...overrides,
});
const support = (
  overrides: Partial<ReconciliationSupport> = {},
): ReconciliationSupport => ({
  kind: 'entry',
  id: 1,
  date: '2026-11-10',
  label: 'AE-1',
  description: 'Venta',
  amount: 100_000,
  type: 'credit',
  required: true,
  selectable: true,
  ...overrides,
});
const explain = (input: Partial<CauseInput>) =>
  explainLines({
    period_start: '2026-11-01',
    lines: [],
    matched: [],
    supports: [],
    other_accounts: [],
    unrecorded: new Set(),
    discarded: new Set(),
    ...input,
  });

describe('conceptOf · lo que dice la descripción', () => {
  it.each([
    ['IMPTO GOBIERNO 4X1000', 'gmf'],
    ['4×1000 GRAVAMEN', 'gmf'],
    ['GMF', 'gmf'],
    ['GRAVAMEN MOVIMIENTO FINANCIERO', 'gmf'],
    ['COMISION TRANSFERENCIA', 'bank_fee'],
    ['COBRO COMISIÓN PAGO NÓMINA', 'bank_fee'],
    ['CUOTA DE MANEJO TARJETA', 'bank_fee'],
    ['IVA COMISION TRANSFERENCIA', 'bank_fee_vat'],
    ['COBRO IVA CUOTA MANEJO', 'bank_fee_vat'],
    ['INTERESES DE SOBREGIRO', 'interest_expense'],
    ['RETEFUENTE', 'withholding_source'],
    ['RETENCION EN LA FUENTE', 'withholding_source'],
    ['RETEICA VENTAS', 'withholding_ica'],
    ['RETE IVA', 'withholding_vat'],
    ['COBRO IVA PAGOS AUTOMATICOS', 'bank_fee_vat'],
    ['IVA', 'bank_fee_vat'],
    ['COBRO GMF', 'gmf'],
    ['GRAVAMEN A LOS MOVIMIENTOS FINANCIEROS', 'gmf'],
    ['COSTO TRANSFERENCIA INTERBANCARIA', 'bank_fee'],
    ['SERVICIO PAGO A PROVEEDORES', 'bank_fee'],
    ['IVA SERVICIO BANCARIO', 'bank_fee_vat'],
    ['COMISION RETIRO CAJERO OTRO BANCO 0123', 'bank_fee'],
    ['CUOTA MANEJO TARJETA VISA CLASICA 1234', 'bank_fee'],
    ['CUOTA DE MANEJO NOVIEMBRE', 'bank_fee'],
    ['CUOTA DE MANEJO TARJ DEB XXXX1234', 'bank_fee'],
    ['INTERESES CREDITO ROTATIVO NO 123', 'interest_expense'],
    ['INTERESES DE MORA', 'interest_expense'],
  ])('%s → %s', (description, concept) => {
    expect(conceptOf({ description, type: 'debit' })).toBe(concept);
  });

  it('los intereses que entran son un ingreso y la comisión devuelta sigue siendo comisión', () => {
    expect(
      conceptOf({ description: 'ABONO INTERESES AHORROS', type: 'credit' }),
    ).toBe('interest_income');
    expect(
      conceptOf({ description: 'DEVOLUCION COMISION', type: 'credit' }),
    ).toBe('bank_fee');
  });

  it.each([
    ['PAGO COMISION JUAN VENTAS', 'debit'],
    ['COMISION VENDEDOR MARIA', 'debit'],
    ['COMISARIATO LA 14', 'debit'],
    ['IVA COMISARIATO LA 14', 'debit'],
    ['COMISION VENTAS JUAN PEREZ', 'debit'],
    ['COMISION JUAN PEREZ', 'debit'],
    ['DEVOLUCION IVA', 'credit'],
    ['PAGO INTERESES CLIENTE', 'credit'],
    ['PAGO INTERESES CESANTIAS', 'debit'],
    ['TRANSFERENCIA A PEDRO', 'debit'],
    ['COMPRA IVANNA MODAS', 'debit'],
    ['PAGO QR', 'credit'],
    ['TRASLADO CUENTA EXENTA GMF', 'debit'],
    ['GMF CUENTA EXENTA', 'debit'],
    ['COSTO SERVICIO DE GRUA', 'debit'],
    ['IVA SERVICIO DE GRUA', 'debit'],
    ['SERVICIO PAGO A PROVEEDORES CARLOS RUIZ', 'debit'],
    ['CUOTA MANEJO CREDITO JUAN PEREZ', 'debit'],
    ['INTERESES CREDITO PEDRO GOMEZ', 'debit'],
    ['', 'debit'],
  ] as const)('ante la duda no hay causa: «%s»', (description, type) => {
    expect(conceptOf({ description, type })).toBeNull();
  });
});

describe('namesBankCost · cómo llama una persona al gasto', () => {
  it.each([
    'Cuota de manejo',
    'Pago cuota de manejo noviembre',
    'Comisiones bancarias noviembre 2026',
    'Comisión Bancolombia',
    'Comisión datáfono',
    'Comisión Wompi',
    'Gastos bancarios',
    'Gasto 4x1000',
    'Pago de gastos financieros',
    'Financieros',
    'Cuota manejo e IVA',
    'Cuota de manejo + IVA',
    'Comisión + IVA Bancolombia',
    'Comisión bancaria con IVA',
    'Comisión bancaria IVA incluido',
    'Retención IVA',
    'Chequera',
    'Datáfono Redeban',
    'Extracto bancario',
    'Cuota manejo Bancolombia nov',
    'Cuotas de manejo',
    'Comisión banco Nov.',
    'Comisión bancaria (2 cobros)',
  ])('%s: sí', (name) => expect(namesBankCost(name)).toBe(true));

  it.each([
    'Taxi mensajería',
    'Fotocopias',
    'Comisión Juan Pérez',
    'Comisión vendedor noviembre',
    'Asesoría financiera',
    'Banco de alimentos',
    'Asesoría + IVA',
    'Comisión Juan Pérez + IVA',
    'Datáfono Bold',
    'Extracto de vainilla',
    'Comisión Hotel del Mar',
    'Cobros',
    'Cuotas computador nov',
    'Pago',
    'Gasto',
    '',
    null,
  ])('%s: no', (name) => expect(namesBankCost(name)).toBe(false));
});

describe('isAcquirer', () => {
  it.each([
    ['ABONO TC 123', true],
    ['ABONO VENTAS TD', true],
    ['ABONO MASTERCARD', true],
    ['BOLD CF', true],
    ['ABONO TRANSFERENCIA FERRETERIA EL PINO LTDA', false],
    ['ABONO ADDISON SAS', false],
  ])('%s → %s', (description, expected) => {
    expect(isAcquirer(line({ description }))).toBe(expected);
  });
});

describe('explainLines', () => {
  const one = (drafts: AdjustmentDraft[]) => {
    expect(drafts).toHaveLength(1);
    return drafts[0];
  };

  it('un ajuste por concepto con todos sus movimientos (P6)', () => {
    const fee = (id: number, amount: number, description: string) =>
      line({ id, amount, description, type: 'debit' });
    const { drafts, causes } = explain({
      lines: [
        fee(1, 5_000, 'COMISION TRANSFERENCIA'),
        fee(2, 7_000, 'CUOTA DE MANEJO'),
        fee(3, 400, '4X1000'),
      ],
    });
    expect(
      drafts.map(({ key, cents, line_ids }) => [key, cents, line_ids]),
    ).toEqual([
      ['bank_fee:debit:2026-11', -1_200_000, [1, 2]],
      ['gmf:debit:2026-11', -40_000, [3]],
    ]);
    expect(causes.get(3)).toMatchObject({ label: '4×1000', source: 'rules' });
  });

  it('lo descartado conserva la causa y no se propone otra vez', () => {
    const { drafts, causes } = explain({
      lines: [line({ description: '4X1000', type: 'debit' })],
      discarded: new Set(['gmf|1']),
    });
    expect(drafts).toEqual([]);
    expect(causes.get(1)?.kind).toBe('gmf');
  });

  it('un movimiento igual a uno ya cruzado el mismo día se avisa, sin ajuste', () => {
    const { drafts, causes } = explain({
      lines: [line({ id: 2 })],
      matched: [line()],
    });
    expect(causes.get(2)?.kind).toBe('duplicate');
    expect(drafts).toEqual([]);
  });

  describe('redondeo (P9)', () => {
    const difference = (pesos: number) =>
      explain({
        lines: [line()],
        supports: [support({ amount: 100_000 + pesos })],
      });

    it.each([1, 49])('propone $%s junto con su registro', (pesos) => {
      expect(one(difference(pesos).drafts)).toMatchObject({
        concept: 'rounding',
        cents: -pesos * 100,
        supports: [{ id: 1 }],
      });
      expect(one(difference(-pesos).drafts).cents).toBe(pesos * 100);
    });

    it('con $50 ya no', () => {
      expect(difference(50).drafts).toEqual([]);
      expect(difference(50).causes.get(1)?.kind).toBe('unknown');
    });

    it('con dos registros posibles, o dos movimientos para uno, no escoge', () => {
      const near = support({ amount: 100_010 });
      expect(
        explain({
          lines: [line()],
          supports: [near, support({ id: 2, amount: 100_020 })],
        }).drafts,
      ).toEqual([]);
      expect(
        explain({ lines: [line(), line({ id: 2 })], supports: [near] }).drafts,
      ).toEqual([]);
    });
  });

  describe('comisión de tarjetas (P7)', () => {
    const deposit = line({ description: 'ABONO REDEBAN', amount: 97_000 });
    const sales = [
      support({ amount: 60_000, date: '2026-11-09' }),
      support({ id: 2, amount: 40_000, date: '2026-11-09' }),
    ];

    it('junta las ventas del día y propone lo que falta', () => {
      expect(
        one(explain({ lines: [deposit], supports: sales }).drafts),
      ).toMatchObject({
        concept: 'card_fee',
        cents: -300_000,
        line_ids: [1],
        supports: [{ id: 1 }, { id: 2 }],
      });
    });

    it('si dos grupos sirven, o ninguno, pide el soporte', () => {
      const other_day = support({ id: 3, amount: 99_000, date: '2026-11-08' });
      for (const supports of [[...sales, other_day], []]) {
        const { drafts, causes } = explain({ lines: [deposit], supports });
        expect(drafts).toEqual([]);
        expect(causes.get(1)?.kind).toBe('missing_support');
      }
    });

    it('en una venta pequeña lo que falta es comisión, no redondeo', () => {
      const small = (amount: number, sale: number) =>
        one(
          explain({
            lines: [{ ...deposit, amount }],
            supports: [support({ amount: sale })],
          }).drafts,
        ).concept;
      expect(small(1_960, 2_000)).toBe('card_fee');
      expect(small(99_970, 100_000)).toBe('rounding');
      // Entró más de lo vendido: eso no lo descuenta nadie.
      expect(small(2_010, 2_000)).toBe('rounding');
    });

    it('más de 10 % no es una comisión', () => {
      const { drafts } = explain({
        lines: [{ ...deposit, amount: 80_000 }],
        supports: sales,
      });
      expect(drafts).toEqual([]);
    });
  });

  it('lo que viene de un periodo anterior se contabiliza con el primer mes', () => {
    const fee = { type: 'debit', description: 'CUOTA DE MANEJO' } as const;
    const { drafts } = explain({
      lines: [
        line({ ...fee, date: '2026-10-28', carried: true }),
        line({ ...fee, id: 2, date: '2026-11-28' }),
        line({ ...fee, id: 3, date: '2026-12-28' }),
      ],
    });
    expect(drafts).toMatchObject([
      { month: '2026-11', line_ids: [1, 2] },
      { month: '2026-12', line_ids: [3] },
    ]);
  });

  describe('traslado entre cuentas propias', () => {
    const out = line({ type: 'debit', description: 'TRANSFERENCIA' });
    const other = {
      ...line({ id: 50, date: '2026-11-11' }),
      bank_account_id: 101,
      bank_account_name: 'Davivienda',
      account_id: 1120,
    };

    it('la contrapartida es la cuenta contable del otro banco', () => {
      expect(
        one(explain({ lines: [out], other_accounts: [other] }).drafts),
      ).toMatchObject({
        key: 'transfer:1:50',
        concept: 'transfer',
        fixed_account_id: 1120,
        counterpart: { id: 50 },
        cents: -10_000_000,
      });
    });

    it('con dos posibles, sin nombre de traslado o a tres días, no', () => {
      const none = (input: Partial<CauseInput>) =>
        expect(explain(input).causes.get(1)?.kind).toBe('unknown');
      none({ lines: [out], other_accounts: [other, { ...other, id: 51 }] });
      none({
        lines: [{ ...out, description: 'PAGO' }],
        other_accounts: [other],
      });
      none({
        lines: [out],
        other_accounts: [{ ...other, date: '2026-11-13' }],
      });
    });
  });

  describe('sugerencia de la IA', () => {
    const asked = (ai_cause: string, type: 'credit' | 'debit' = 'debit') =>
      explain({
        lines: [{ ...line({ type }), ai_cause, ai_confidence: 0.8 }],
      });

    it('va aparte de lo reconocido por regla y marcada', () => {
      expect(one(asked('gmf').drafts)).toMatchObject({
        key: 'gmf:debit:2026-11:ai',
        source: 'ai',
        confidence: 0.8,
      });
    });

    it('«no sé», un concepto inventado o en el sentido contrario no proponen nada', () => {
      for (const result of [
        asked('unknown'),
        asked('loan'),
        asked('interest_expense', 'credit'),
      ]) {
        expect(result.drafts).toEqual([]);
        expect(result.causes.get(1)?.kind).toBe('unknown');
      }
    });
  });
});

describe('withoutNames · lo que se le muestra a la IA', () => {
  it.each([
    ['PAGO JUAN PEREZ', 'pago [oculto] [oculto]'],
    ['COMISION JUAN PEREZ', 'comision [oculto] [oculto]'],
    ['INTERESES CREDITO PEDRO GOMEZ', 'intereses credito [oculto] [oculto]'],
    ['ABONO PEDRO MORA', 'abono [oculto] [oculto]'],
    ['CARGO JULIO', 'cargo [oculto]'],
    ['CGO SERV 900123456', 'cgo serv [oculto]'],
    ['Intereses de mora', 'intereses de mora'],
    ['Intereses de mora 12', 'intereses de [oculto] [oculto]'],
    // Cédulas, NIT y valores inventados, escritos con puntos o espacios.
    [
      'DEBITO CC 1.032.456.789',
      'debito [oculto] [oculto] [oculto] [oculto] [oculto]',
    ],
    [
      'CARGO NIT 900.123.456-7',
      'cargo [oculto] [oculto] [oculto] [oculto] [oculto]',
    ],
    ['CARGO 1 032 456', 'cargo [oculto] [oculto] [oculto]'],
    ['CARGO POR VALOR 1.250.000', 'cargo por valor [oculto] [oculto] [oculto]'],
    ['CARGO POR VALOR $950', 'cargo por valor [oculto]'],
    ['COBRO BANCO 4x1000', 'cobro banco 4x1000'],
    ['COBRO BANCO 4 X 1.000', 'cobro banco 4x1000'],
    ['COBRO BANCO 4 por mil 1.250', 'cobro banco 4x1000 [oculto] [oculto]'],
  ])('%s → %s', (description, shown) => {
    expect(withoutNames(description)).toBe(shown);
  });

  it('sin ninguna palabra del banco no hay qué preguntar', () => {
    expect(withoutNames('JUAN PEREZ')).toBeNull();
    expect(withoutNames('')).toBeNull();
  });
});
