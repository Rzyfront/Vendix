import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import { SuppliersBulkImportHandler, supplierBankType } from './suppliers-bulk-import.handler';

describe('SuppliersBulkImportHandler · lo que escribe la persona', () => {
  it.each([
    ['ahorros', 'savings'],
    ['Cuenta de ahorros', 'savings'],
    ['Cta. corriente', 'checking'],
    ['CORRIENTE', 'checking'],
    ['Ahorros o corriente', null],
    ['Nequi', null],
  ])('tipo de cuenta «%s» → %s', (written, type) => expect(supplierBankType(written)).toBe(type));

  const read = async (mapped: Record<string, string>) => {
    const none = { findMany: jest.fn().mockResolvedValue([]) };
    const handler = new SuppliersBulkImportHandler({ suppliers: none } as never, {} as never, new BulkColumnMapperService());
    const out = await handler.dryRun({
      raw_rows: [{ row_number: 2, mapped }],
      missing_required: [],
      input: { mode: 'create', uniqueness_rule: 'reject' },
    } as never);
    return (out as unknown as { rows: { data: Record<string, any> }[] }).rows[0].data;
  };

  it.each([
    ['Activo', 'active'],
    ['Sí', 'active'],
    ['VERDADERO', 'active'],
    ['1', 'active'],
    ['Inactivo', 'inactive'],
    ['No', 'inactive'],
    ['0', 'inactive'],
    ['FALSE', 'inactive'],
    ['FALSO', 'inactive'],
    ['N', 'inactive'],
    ['Archivado', 'inactive'],
    ['Cancelado', 'inactive'],
    ['Vetado', 'inactive'],
    ['Bloqueado', 'inactive'],
    ['Bloqueado por cartera', 'inactive'],
    ['Retirado', 'inactive'],
    ['Suspendido', 'inactive'],
    ['', undefined],
  ])('estado «%s» → %s', async (state, saved) => expect((await read({ name: 'Granos', code: 'G1', state })).state).toBe(saved));

  it('estado no reconocido emite aviso en revisión y no lo marca activo por silencio', async () => {
    const none = { findMany: jest.fn().mockResolvedValue([]) };
    const handler = new SuppliersBulkImportHandler({ suppliers: none } as never, {} as never, new BulkColumnMapperService());
    const out = await handler.dryRun({
      raw_rows: [{ row_number: 2, mapped: { name: 'Granos', code: 'G1', state: 'En revisión' } }],
      missing_required: [],
      input: { mode: 'create', uniqueness_rule: 'reject' },
    } as never);
    expect((out as unknown as { rows: { data: Record<string, any> }[] }).rows[0].data.state).toBeUndefined();
    expect(out.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'state', code: 'INVALID_SUPPLIER_STATE', severity: 'warning' }),
      ]),
    );
  });

  it('QUI-1471 · un tipo de cuenta que no se reconoce se avisa, no se omite en silencio', async () => {
    const none = { findMany: jest.fn().mockResolvedValue([]) };
    const handler = new SuppliersBulkImportHandler({ suppliers: none } as never, {} as never, new BulkColumnMapperService());
    const out = await handler.dryRun({
      raw_rows: ['Nequi', 'Ahorros'].map((bank_account_type, i) => ({ row_number: i + 2, mapped: { name: `Granos ${i}`, code: `G${i}`, bank_account_type } })),
      missing_required: [],
      input: { mode: 'create', uniqueness_rule: 'reject' },
    } as never);
    expect(out.issues.filter((i) => i.field === 'bank_account_type')).toEqual([
      expect.objectContaining({ row: 2, code: 'INVALID_BANK_ACCOUNT_TYPE', severity: 'warning', message: expect.stringContaining('Nequi') }),
    ]);
  });

  it('parseBoolean reconoce VERDADERO y FALSO en español', () => {
    const mapper = new BulkColumnMapperService();
    expect(mapper.parseBoolean('VERDADERO')).toBe(true);
    expect(mapper.parseBoolean('verdadero')).toBe(true);
    expect(mapper.parseBoolean('FALSO')).toBe(false);
    expect(mapper.parseBoolean('falso')).toBe(false);
  });

  it('guarda el código del país escrito por su nombre', async () => {
    const data = await read({ name: 'Granos', code: 'G1', address_line1: 'Calle 1', city: 'Quito', country_code: 'Ecuador' });
    expect(data.address.country_code).toBe('EC');
  });
});
