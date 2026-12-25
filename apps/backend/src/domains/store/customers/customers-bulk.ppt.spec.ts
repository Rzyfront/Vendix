import { CustomersBulkService } from './customers-bulk.service';
import { RequestContextService } from '@common/context/request-context.service';

describe('CustomersBulkService — filas con PPT (QUI-1268)', () => {
  const create = jest.fn();
  let service: CustomersBulkService;

  /** 10 clientes; la fila 6 del Excel trae PPT con el número indicado. */
  const file = (pptNumber: string) =>
    Array.from({ length: 10 }, (_, i) => ({
      first_name: `Cliente ${i}`,
      email: `cliente${i}@mail.com`,
      document_type: i === 4 ? 'PPT' : 'CC',
      document_number: i === 4 ? pptNumber : `10203040${10 + i}`,
      row_number: i + 2,
    }));

  beforeEach(() => {
    create.mockReset();
    create.mockImplementation(async (_storeId, dto) => ({ id: 1, ...dto }));
    service = new CustomersBulkService({} as any, { create } as any, {} as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('registra los 10 clientes, incluido el de PPT', async () => {
    const result = await service.uploadCustomers({
      customers: file('4829137'),
    } as any);

    expect(result).toMatchObject({ successful: 10, failed: 0 });
    expect(create).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        document_type: 'PPT',
        document_number: '4829137',
      }),
    );
  });

  it.each(['48A9137', '482913756'])(
    'con el PPT %s falla solo esa fila, con su número y el formato esperado',
    async (pptNumber) => {
      const result = await service.uploadCustomers({
        customers: file(pptNumber),
      } as any);

      expect(result).toMatchObject({ successful: 9, failed: 1 });
      const failed = result.results.find((r) => r.status === 'error')!;
      expect(failed.row_number).toBe(6);
      expect(failed.message).toContain('Fila 6');
      expect(failed.row_error).toMatchObject({
        row: 6,
        field: 'document_number',
        message: expect.stringContaining('solo números, de 1 a 8 dígitos'),
        suggestion: expect.stringContaining('PPT: solo números, 1-8'),
      });
    },
  );
});
