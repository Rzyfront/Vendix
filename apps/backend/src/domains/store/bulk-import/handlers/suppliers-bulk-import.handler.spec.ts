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
    ['Inactivo', 'inactive'],
    ['Bloqueado', 'inactive'],
    ['Retirado', 'inactive'],
    ['Suspendido', 'inactive'],
    ['', undefined],
  ])('estado «%s» → %s', async (state, saved) => expect((await read({ name: 'Granos', code: 'G1', state })).state).toBe(saved));

  it('guarda el código del país escrito por su nombre', async () => {
    const data = await read({ name: 'Granos', code: 'G1', address_line1: 'Calle 1', city: 'Quito', country_code: 'Ecuador' });
    expect(data.address.country_code).toBe('EC');
  });
});
