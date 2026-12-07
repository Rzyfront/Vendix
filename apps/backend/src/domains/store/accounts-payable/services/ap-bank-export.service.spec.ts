import { ApBankExportService, csvField } from './ap-bank-export.service';
import { RequestContextService } from '../../../../common/context/request-context.service';

// Lunes 7 de diciembre de 2026, 10:30 en Bogotá.
const NOW = new Date('2026-12-07T15:30:45.000Z');

function payable(id: number, balance: string, supplier: Partial<Record<string, string | null>>, doc: string | null = `FV-${id}`) {
  return {
    id,
    balance,
    currency: 'COP',
    due_date: new Date('2026-12-10T00:00:00.000Z'),
    document_number: doc,
    supplier: {
      id: 100 + id,
      name: 'Proveedor',
      tax_id: '900123456',
      bank_name: 'Bancolombia',
      bank_account_number: '123456789',
      bank_account_type: 'savings',
      ...supplier,
    },
  };
}

function build(records: ReturnType<typeof payable>[]) {
  const prisma = {
    accounts_payable: { findMany: jest.fn().mockResolvedValue(records) },
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
    },
  };
  jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(1);
  return { service: new ApBankExportService(prisma as any), prisma };
}

describe('ApBankExportService (QUI-1113)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('dos archivos del mismo minuto no repiten la referencia del lote', async () => {
    const { service } = build([payable(41, '1000.00', {})]);

    const first = await service.generateBatchExport({}, NOW);
    const second = await service.generateBatchExport({}, new Date(NOW.getTime() + 5000));

    expect(first.batch_reference).toBe('L261207103045');
    expect(second.batch_reference).toBe('L261207103050');
    expect(second.items[0].reference).not.toBe(first.items[0].reference);
  });

  it('no expone IDs internos: cada fila lleva la referencia del lote', async () => {
    const { service } = build([payable(41, '1000.00', {}), payable(42, '2500.50', {})]);

    const result = await service.generateBatchExport({}, NOW);
    const lines = result.content.split('\n');

    expect(result.batch_reference).toBe('L261207103045');
    expect(lines[1].endsWith(',FV-41,L261207103045001')).toBe(true);
    expect(lines[2].endsWith(',FV-42,L261207103045002')).toBe(true);
    expect(result.content).not.toContain('AP-41');
    expect(result.items.map((i) => [i.accounts_payable_id, i.reference])).toEqual([
      [41, 'L261207103045001'],
      [42, 'L261207103045002'],
    ]);
  });

  it('el total cuadra con la suma exacta de las filas del archivo', async () => {
    const { service } = build([
      payable(1, '0.10', {}),
      payable(2, '0.20', {}),
      payable(3, '1234567.89', {}),
    ]);

    const result = await service.generateBatchExport({}, NOW);
    const fileSum = result.content
      .split('\n')
      .slice(1)
      .reduce((acc, line) => acc + Math.round(Number(line.split(',')[5]) * 100), 0);

    expect(result.total_amount).toBe(1234568.19);
    expect(fileSum).toBe(123456819);
    expect(result.count).toBe(3);
  });

  it('deja por fuera, y avisa, lo que no se puede pagar por banco', async () => {
    const { service } = build([
      payable(1, '500.00', { bank_account_number: null }),
      payable(2, '0.00', {}),
      payable(3, '700.00', {}),
    ]);

    const result = await service.generateBatchExport({}, NOW);

    expect(result.count).toBe(1);
    expect(result.total_amount).toBe(700);
    expect(result.skipped).toEqual([
      expect.objectContaining({ accounts_payable_id: 1, amount: 500, reason: 'missing_bank_account' }),
    ]);
    expect(result.content.split('\n')).toHaveLength(2);
  });

  it('un nombre con coma o comillas no corre las columnas', async () => {
    const { service } = build([payable(1, '10.00', { name: 'Distribuidora "La 14", S.A.S.' })]);

    const result = await service.generateBatchExport({}, NOW);

    expect(result.content.split('\n')[1].startsWith('"Distribuidora ""La 14"", S.A.S.",')).toBe(true);
    expect(csvField('simple')).toBe('simple');
  });
});
