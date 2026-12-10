import { InvoicingService } from './invoicing.service';
import { InvoiceNumberGenerator } from './utils/invoice-number-generator';
import { FakeDb } from './utils/numbering-fake-db.testing';

/**
 * P3-1 (r6) · La liberación nueva del consecutivo, sobre la base en memoria y
 * el generador REAL: el número se confirma en la transacción del generador, y
 * si después falla la escritura del documento, vuelve a la bolsa en vez de
 * quedar quemado.
 */

const VALID_CLTEC = 'fc8eac422eba16e22ffd8c6f94b3f40a6e38162c';

const buildGenerator = (db: FakeDb) => {
  const client = db.client();
  return new InvoiceNumberGenerator(
    { withoutScope: () => client } as any,
    { resolveAccountingEntityForFiscal: jest.fn() } as any,
    {
      reveal: jest.fn(
        (stored: any) =>
          stored?.technical_key_encrypted ?? stored?.technical_key ?? null,
      ),
    } as any,
    { emit: jest.fn() } as any,
  );
};

const recycles = (db: FakeDb) => db.rows('invoice_number_recycles');
const reservations = (db: FakeDb, number: number) =>
  db.rows('invoice_number_reservations').filter((r) => r.number === number);

describe('P3-1 · createIdempotently: falla la transacción exterior después del insert', () => {
  const KEY_1 = '3dd5fe96-659c-4ef7-b489-753007e411ca';
  const KEY_2 = '7b1e7a4c-2f0e-4a51-9a7e-0f6d2b6c9e11';
  const context = {
    organization_id: 1,
    accounting_entity_id: 77,
    store_id: 5,
    document_type: 'sales_invoice',
  };

  const build = () => {
    const db = new FakeDb({
      accounting_entities: [
        { id: 77, fiscal_scope: 'STORE', store_id: 5, organization_id: 1 },
      ],
      stores: [{ id: 5, name: 'Tienda 5', organization_id: 1, is_active: true }],
      invoice_resolutions: [
        {
          id: 9,
          accounting_entity_id: 77,
          organization_id: 1,
          store_id: 5,
          document_type: 'sales_invoice',
          prefix: 'FE',
          resolution_number: '18764000001234',
          range_from: 1,
          range_to: 20,
          current_number: 10,
          technical_key: VALID_CLTEC,
        },
      ],
    });
    const generator = buildGenerator(db);
    const tx = db.tx();
    let fail_commit = true;

    const service: any = Object.create(InvoicingService.prototype);
    service.invoice_number_generator = generator;
    service.event_emitter = { emit: jest.fn() };
    service.prisma = {
      invoices: tx.invoices,
      // Simula el fallo del COMMIT de la transacción exterior: el documento ya
      // se insertó y el callback terminó, pero la base lo revierte.
      $transaction: async (cb: (tx: any) => Promise<any>) => {
        const before = db.rows('invoices').map((r) => ({ ...r }));
        const result = await cb(tx);
        if (fail_commit) {
          db.tables.invoices = before;
          throw new Error('commit failed');
        }
        return result;
      },
    };
    jest
      .spyOn(service, 'getContext')
      .mockReturnValue({ store_id: 5, organization_id: 1 });
    // `create` real en lo que importa aquí: numera con el generador (que
    // confirma en su propia transacción), inserta en la exterior y entrega el
    // número por `on_number_assigned`.
    jest
      .spyOn(service, 'create')
      .mockImplementation(async (dto: any, options: any) => {
        const assigned = await generator.generateNextNumber({
          organization_id: 1,
          accounting_entity_id: 77,
          document_type: 'sales_invoice',
          store_id: 5,
        });
        const invoice = await options.transaction.invoices.create({
          data: {
            organization_id: 1,
            store_id: 5,
            accounting_entity_id: 77,
            resolution_id: assigned.resolution_id,
            invoice_number: assigned.invoice_number,
            client_request_id: dto.client_request_id,
          },
        });
        options.on_number_assigned(assigned, context);
        return invoice;
      });

    return { db, service, allowCommit: () => (fail_commit = false) };
  };

  afterEach(() => jest.restoreAllMocks());

  it('el número se libera (sin reserva) y el siguiente documento lo vuelve a sacar', async () => {
    const { db, service, allowCommit } = build();

    await expect(
      service.createIdempotently({ client_request_id: KEY_1 }),
    ).rejects.toThrow('commit failed');

    expect(db.rows('invoices')).toHaveLength(0);
    expect(recycles(db)).toEqual([
      expect.objectContaining({
        resolution_id: 9,
        prefix: 'FE',
        number: 11,
        status: 'available',
        reason: 'document_creation_failed',
        reused_at: null,
      }),
    ]);
    expect(reservations(db, 11)).toHaveLength(0);
    expect(service.event_emitter.emit).not.toHaveBeenCalled();

    allowCommit();
    const { invoice, replayed } = await service.createIdempotently({
      client_request_id: KEY_2,
    });

    expect(replayed).toBe(false);
    expect(invoice).toMatchObject({ invoice_number: 'FE11', resolution_id: 9 });
    // Se anota el reciclado DESPUÉS del commit, con el id real del documento.
    expect(recycles(db)[0]).toMatchObject({
      status: 'reused',
      reused_by_document_id: invoice.id,
    });
    expect(db.row('invoice_resolutions', 9).current_number).toBe(11);
  });
});
