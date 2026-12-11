import { assertPrefixNotUsedByOtherStore } from './store-prefix-ownership.util';
import { DIAN_HABILITATION_PREFIX } from '../dian-config/habilitation-numbering.util';

describe('assertPrefixNotUsedByOtherStore', () => {
  /** Fila vigente de la tienda 12 con el prefijo dado. */
  const otherStoreRow = (prefix: string) => ({
    id: 900,
    prefix,
    document_type: 'sales_invoice',
    store_id: 12,
    is_active: true,
    archived_at: null,
    valid_to: new Date('2099-01-01'),
    current_number: 0,
    range_from: 1,
    store: { id: 12, name: 'Tienda Sur' },
    establishments: [],
  });

  const clientWith = (rows: any[]) => ({
    invoice_resolutions: { findMany: jest.fn().mockResolvedValue(rows) },
  });

  const input = (prefix: string) => ({
    organization_id: 1,
    prefix,
    document_type: 'sales_invoice',
    owner_store_ids: [5],
  });

  it('P3-4 · el prefijo de habilitación SETP no se juzga: la DIAN lo reparte a todos los NIT', async () => {
    const client = clientWith([otherStoreRow(DIAN_HABILITATION_PREFIX)]);

    await expect(
      assertPrefixNotUsedByOtherStore(client, input(DIAN_HABILITATION_PREFIX)),
    ).resolves.toBeUndefined();
    expect(client.invoice_resolutions.findMany).not.toHaveBeenCalled();
  });

  it('cualquier otro prefijo vigente de otra tienda sí se rechaza con 018', async () => {
    const client = clientWith([otherStoreRow('FE')]);

    await expect(
      assertPrefixNotUsedByOtherStore(client, input('FE')),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_018' });
  });
});
