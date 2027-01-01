import { Prisma } from '@prisma/client';

import { validate } from 'class-validator';
import { readFileSync } from 'fs';
import { join } from 'path';

import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { CreateVendorSupportDocumentDto } from './dto/create-vendor-support-document.dto';
import { VendorSupportDocumentsService } from './vendor-support-documents.service';
import { VendorSupportFiscalListener } from './vendor-support-fiscal.listener';

/**
 * QUI-1377 — Como súper administrador, quiero crear, aprobar, corregir y anular
 * documentos soporte de Vendix sin duplicar envíos ni descuadrar los libros.
 */
describe('VendorSupportDocumentsService · flujo (QUI-1377)', () => {
  const form = {
    vendor_document_type: '31',
    vendor_nit: '900.123.456',
    vendor_nit_dv: '8',
    vendor_name: 'Proveedor SAS',
    vendor_person_type: '1',
    vendor_country_code: 'CO',
    vendor_city_code: '05001',
    vendor_address: 'Calle 10 # 20-30',
    vendor_postal_code: '050021',
    invoice_number: 'CC-1',
    issue_date: '2026-06-01',
    items: [{ description: 'Asesoría', quantity: 2, unit_price: 50000 }],
    tax_rate: 19,
    payment_form: '1',
    payment_means_code: '47',
    account_code: '513530',
  };
  const storedDoc = {
    id: 7,
    organization_id: 1,
    ...form,
    vendor_nit: '900123456',
    vendor_city_name: 'MEDELLÍN',
    issue_date: new Date('2026-06-01T00:00:00Z'),
    due_date: null,
    subtotal: new Prisma.Decimal(100000),
    tax_amount: new Prisma.Decimal(19000),
    total: new Prisma.Decimal(119000),
    tax_rate: new Prisma.Decimal(19),
    withholdings: [],
    withholding_amount: new Prisma.Decimal(0),
    status: 'pending',
  };

  const build = (
    doc: Record<string, unknown> = {},
    transmission: Record<string, unknown> | null = null,
    entry: { id: number } | null = { id: 500 },
  ) => {
    let row: any = { ...storedDoc, ...doc };
    const tx_row = transmission
      ? { id: 90, source_id: 7, ...transmission }
      : null;
    const apply = ({ data }: any) => {
      row = { ...row, ...data };
      return row;
    };
    const db: any = {
      $executeRaw: jest.fn(),
      chart_of_accounts: {
        findFirst: jest.fn(async ({ where }: any) => ({
          code: where.code,
          name: 'Cuenta',
          is_active: true,
          accepts_entries: true,
        })),
      },
      withholding_concepts: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 3,
            code: 'HON',
            name: 'Honorarios',
            rate: new Prisma.Decimal('0.1'),
            min_uvt_threshold: new Prisma.Decimal(0),
            withholding_type: 'retefuente',
            account_code: null,
            official_code: null,
            official_since: null,
          },
        ]),
      },
      vendor_support_documents: {
        findFirst: jest.fn(async () => ({ ...row })),
        create: jest.fn(async (args: any) => ({ id: 7, ...apply(args) })),
        update: jest.fn(async (args: any) => apply(args)),
        updateMany: jest.fn(async (args: any) => {
          if (args.where.status !== row.status) return { count: 0 };
          const { updated_at } = args.where;
          if (updated_at && !(row.updated_at < updated_at.lt)) return { count: 0 };
          apply(args);
          return { count: 1 };
        }),
      },
      fiscal_transmissions: {
        findMany: jest.fn(async () => (tx_row ? [tx_row] : [])),
        findFirst: jest.fn(async () => tx_row),
        update: jest.fn(),
      },
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(entry),
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entry_lines: {
        updateMany: jest.fn(),
        findMany: jest.fn().mockResolvedValue([{ id: 61 }, { id: 62 }]),
      },
      tax_declaration_drafts: { findMany: jest.fn().mockResolvedValue([]) },
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    db.$transaction = jest.fn((work: any) => work(db));
    const emitAsync = jest.fn().mockResolvedValue([]);
    const service = new VendorSupportDocumentsService(
      { withoutScope: () => db } as any,
      {
        getPlatformContext: jest
          .fn()
          .mockResolvedValue({ organization_id: 1, accounting_entity_id: 5 }),
      } as any,
      {} as any,
      { emitAsync } as any,
    );
    return { service, db, emitAsync };
  };
  const events = (emitAsync: jest.Mock) =>
    emitAsync.mock.calls.map(([name]) => name);

  describe('crear', () => {
    it('calcula los valores y las retenciones en el servidor', async () => {
      const { service, db } = build();
      await service.create(
        { ...form, withholding_concept_ids: [3] } as any,
        9,
      );
      const data = db.vendor_support_documents.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        vendor_nit: '900123456',
        vendor_nit_dv: '8',
        vendor_city_code: '05001',
        vendor_department_code: '05',
        status: 'pending',
      });
      expect(Number(data.subtotal)).toBe(100000);
      expect(Number(data.tax_amount)).toBe(19000);
      expect(Number(data.total)).toBe(119000);
      expect(Number(data.withholding_amount)).toBe(10000);
      expect(data.withholdings[0]).toMatchObject({
        role: 'practiced',
        base: 100000,
        amount: 10000,
      });
    });

    it.each([
      ['DV errado', { vendor_nit_dv: '1' }, /dígito de verificación/],
      ['sin ciudad', { vendor_city_code: undefined }, /ciudad/],
      ['NIT con letras', { vendor_nit: 'AB12' }, /solo puede tener números/],
      ['documento extranjero con símbolos', { vendor_document_type: '41', vendor_nit: 'AB/12' }, /letras y números/],
      ['código postal que no es de Colombia', { vendor_postal_code: '0500' }, /6 dígitos/],
      ['residente sin código postal', { vendor_postal_code: undefined }, /código postal/],
      ['total que no cabe en la base', { items: [{ description: 'x', quantity: 99999999, unit_price: 999999999999 }] }, /demasiado alto/],
      ['NIT fuera de Colombia', { vendor_country_code: 'US' }, /NIT colombiano/],
      ['país fuera de la tabla DIAN', { vendor_document_type: '41', vendor_country_code: 'XK' }, /país/],
      ['NIT de otro país en Colombia', { vendor_document_type: '50' }, /RUT/],
      ['fecha futura', { issue_date: '2999-01-01' }, /futura/],
      ['crédito sin vencimiento', { payment_form: '2' }, /vencimiento/],
    ])('no guarda: %s', async (_name, change, message) => {
      const { service, db } = build();
      await expect(
        service.create({ ...form, ...change } as any, 9),
      ).rejects.toThrow(message);
      expect(db.vendor_support_documents.create).not.toHaveBeenCalled();
    });

    it('acepta un proveedor del exterior con su ciudad y país', async () => {
      const { service, db } = build();
      await service.create(
        {
          ...form,
          vendor_document_type: '50',
          vendor_country_code: 'US',
          vendor_city_code: undefined,
          vendor_city_name: 'Miami',
        } as any,
        9,
      );
      expect(
        db.vendor_support_documents.create.mock.calls[0][0].data,
      ).toMatchObject({
        vendor_country_code: 'US',
        vendor_city_name: 'Miami',
        vendor_city_code: null,
        vendor_nit_dv: null,
      });
    });
  });

  it.each([
    ['pasaporte', '41', 'ab-123.456', 'AB123456'],
    ['NIT de otro país', '50', 'IE1234567X', 'IE1234567X'],
    ['NIT de otro país con guion', '50', '12-3456789', '123456789'],
  ])('conserva las letras del documento: %s', async (_name, type, typed, saved) => {
    const { service, db } = build();
    await service.create(
      {
        ...form,
        vendor_document_type: type,
        vendor_nit: typed,
        vendor_nit_dv: undefined,
        vendor_country_code: 'US',
        vendor_city_code: undefined,
        vendor_city_name: 'Miami',
        vendor_postal_code: '33101-12',
      } as any,
      9,
    );
    expect(
      db.vendor_support_documents.create.mock.calls[0][0].data,
    ).toMatchObject({ vendor_nit: saved, vendor_postal_code: '33101-12' });
  });

  it.each([
    ['31', true],
    ['41', true],
    ['13', false],
    ['48', false],
  ])('documento %s: la DIAN lo admite = %s', async (type, accepted) => {
    const dto = Object.assign(new CreateVendorSupportDocumentDto(), {
      ...form,
      vendor_document_type: type,
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'vendor_document_type')).toBe(
      !accepted,
    );
  });

  describe('aprobar', () => {
    it('contabiliza y luego pide el envío con el evento propio de la plataforma', async () => {
      const { service, emitAsync } = build();
      const result = await service.approve(7, 9);
      expect(events(emitAsync)).toEqual([
        'expense.approved',
        'vendor_support_document.approved',
      ]);
      expect(emitAsync.mock.calls[0][1]).toMatchObject({
        expense_kind: 'vendor_support_document',
        amount: 119000,
        support_document: { tax_amount: 19000 },
      });
      expect(result).toMatchObject({
        status: 'approved',
        approved_journal_entry_id: 500,
        actions: { can_transmit: true },
      });
    });

    it('si el envío automático no arranca, queda aprobado y devuelve el motivo', async () => {
      const { service, emitAsync } = build();
      const listener = new VendorSupportFiscalListener({
        transmit: jest
          .fn()
          .mockRejectedValue(
            new VendixHttpException(
              ErrorCodes.FISCAL_RESOLUTION_MISSING,
              'La resolución no está vigente.',
            ),
          ),
      } as any);
      emitAsync.mockImplementation(async (name: string, payload: any) =>
        name === 'vendor_support_document.approved'
          ? [await listener.onDocumentApproved(payload)]
          : [],
      );
      expect(await service.approve(7, 9)).toMatchObject({
        status: 'approved',
        send_error: 'La resolución no está vigente.',
      });
    });

    it('un error interno no llega a la pantalla con su detalle técnico', async () => {
      const listener = new VendorSupportFiscalListener({
        transmit: jest.fn().mockRejectedValue(new Error('P2028 connection')),
      } as any);
      const { send_error } = await listener.onDocumentApproved({
        document_id: 7,
      });
      expect(send_error).toMatch(/error inesperado/);
    });

    it('un segundo clic no repite el asiento ni el envío', async () => {
      const { service, emitAsync } = build();
      await service.approve(7, 9);
      emitAsync.mockClear();
      await service.approve(7, 9);
      expect(emitAsync).not.toHaveBeenCalled();
    });

    it('un documento anterior sin datos del proveedor no se aprueba', async () => {
      const { service, emitAsync } = build({ vendor_document_type: null });
      await expect(service.approve(7, 9)).rejects.toThrow(/Completa los datos/);
      expect(emitAsync).not.toHaveBeenCalled();
    });
  });

  describe('aprobado sin asiento porque el servidor se reinició', () => {
    const OLD = new Date(Date.now() - 10 * 60 * 1000);

    it('la pantalla lo avisa y contabilizar no repite el envío', async () => {
      const { service, db, emitAsync } = build(
        { status: 'approved', updated_at: OLD },
        null,
        null,
      );
      expect((await service.findOne(7)).actions.can_post_entry).toBe(true);
      emitAsync.mockImplementation(async () => {
        db.accounting_entries.findFirst.mockResolvedValue({ id: 501 });
        return [];
      });
      const [first] = await Promise.all([
        service.approve(7, 9),
        service.approve(7, 9),
      ]);
      expect(events(emitAsync)).toEqual(['expense.approved']);
      expect(first.approved_journal_entry_id).toBe(501);
      expect((await service.findOne(7)).actions.can_post_entry).toBe(false);
    });

    it('uno pagado registra también el pago', async () => {
      const { service, emitAsync, db } = build(
        { status: 'paid', updated_at: OLD },
        null,
        null,
      );
      db.accounting_entries.findFirst.mockImplementation(
        async ({ where }: any) =>
          events(emitAsync).includes(
            where.source_type.replace('vendor_support_document', 'expense'),
          )
            ? { id: 502 }
            : null,
      );
      await service.approve(7, 9);
      expect(events(emitAsync)).toEqual(['expense.approved', 'expense.paid']);
    });

    it('mientras se está contabilizando no ofrece repetirlo', async () => {
      const { service, emitAsync } = build(
        { status: 'approved', updated_at: new Date() },
        null,
        null,
      );
      expect((await service.findOne(7)).actions.can_post_entry).toBe(false);
      await service.approve(7, 9);
      expect(emitAsync).not.toHaveBeenCalled();
    });
  });

  it('no toma como suyo el asiento de un gasto de tienda con el mismo id', async () => {
    const { service, db } = build({ status: 'approved' }, null, null);
    await service.void(7, 9);
    const legacy = db.accounting_entries.findFirst.mock.calls
      .map(([args]: any) => args.where)
      .filter((where: any) => where.source_type === 'expense.approved');
    expect(legacy).toHaveLength(1);
    expect(legacy[0].store_id).toBeNull();
    expect(Number(legacy[0].total_debit)).toBe(119000);
  });

  it('el envío automático no escucha los gastos de las tiendas', () => {
    const metadata = Reflect.getMetadata(
      'EVENT_LISTENER_METADATA',
      VendorSupportFiscalListener.prototype.onDocumentApproved,
    );
    expect([metadata].flat().map((m: any) => m.event)).toEqual([
      'vendor_support_document.approved',
    ]);
  });

  it('paga el total menos las retenciones', async () => {
    const { service, emitAsync } = build({
      status: 'approved',
      withholding_amount: new Prisma.Decimal(10000),
    });
    await service.markPaid(7, 9);
    expect(emitAsync).toHaveBeenCalledWith(
      'expense.paid',
      expect.objectContaining({
        amount: 109000,
        expense_kind: 'vendor_support_document',
      }),
    );
  });

  const rejected = {
    transmission_status: 'rejected',
    provider_response: {
      dian_status_code: '99',
      dian_errors: [{ code: 'DSAJ01', message: 'nombre' }],
    },
  };
  const uncertain = {
    transmission_status: 'error',
    error_code: 'VENDOR_SUPPORT_FISCAL_UNCERTAIN',
  };

  describe('corregir un rechazado', () => {
    it('permite cambiar los datos del proveedor', async () => {
      const { service, db } = build({ status: 'approved' }, rejected);
      await service.update(7, { vendor_address: 'Carrera 1 # 2-3' } as any, 9);
      expect(
        db.vendor_support_documents.update.mock.calls[0][0].data.vendor_address,
      ).toBe('Carrera 1 # 2-3');
    });

    describe('proveedor equivocado', () => {
      const other = { vendor_nit: '800197268', vendor_nit_dv: '4', vendor_name: 'Proveedor B' };
      const posted = (db: any) =>
        db.accounting_entries.findMany.mockImplementation(async ({ where }: any) =>
          where.source_type === 'vendor_support_document.approved'
            ? [{ id: 500, entry_date: new Date('2026-06-03T00:00:00Z'), accounting_entity_id: 5 }]
            : [],
        );

      it('pasa sus asientos al proveedor nuevo', async () => {
        const { service, db } = build({ status: 'approved' }, rejected);
        posted(db);
        await service.update(7, other as any, 9);
        expect(db.accounting_entry_lines.updateMany).toHaveBeenCalledTimes(1);
        expect(db.accounting_entry_lines.updateMany).toHaveBeenCalledWith({
          where: { entry_id: { in: [500] } },
          data: expect.objectContaining({
            third_party_type: 'supplier',
            third_party_name: 'Proveedor B',
            third_party_tax_id: '800197268',
            third_party_dv: '4',
          }),
        });
      });

      it('con el período cerrado no lo cambia y dice cómo seguir', async () => {
        const { service, db } = build({ status: 'approved' }, rejected);
        posted(db);
        db.fiscal_periods.findFirst.mockResolvedValue({ id: 1, name: '2026-06' });
        await expect(service.update(7, other as any, 9)).rejects.toThrow(
          /período contable .* cerrado/,
        );
        expect(db.accounting_entry_lines.updateMany).not.toHaveBeenCalled();
        expect(db.vendor_support_documents.update).not.toHaveBeenCalled();
      });

      it('completar el tipo de documento no toca un período cerrado', async () => {
        const { service, db } = build(
          { status: 'approved', vendor_document_type: null },
          rejected,
        );
        posted(db);
        db.fiscal_periods.findFirst.mockResolvedValue({ id: 1, name: '2026-06' });
        await service.update(7, { vendor_document_type: '31' } as any, 9);
        expect(db.accounting_entry_lines.updateMany).not.toHaveBeenCalled();
        expect(db.vendor_support_documents.update).toHaveBeenCalled();
      });

      it('sin cambiar el proveedor no toca los asientos', async () => {
        const { service, db } = build({ status: 'approved' }, rejected);
        await service.update(7, { vendor_address: 'Carrera 1 # 2-3' } as any, 9);
        expect(db.accounting_entries.findMany).not.toHaveBeenCalled();
        expect(db.accounting_entry_lines.updateMany).not.toHaveBeenCalled();
      });
    });

    it('la fecha solo se corrige dentro del mismo mes', async () => {
      const { service, db } = build({ status: 'approved' }, rejected);
      await expect(
        service.update(7, { issue_date: '2026-05-31' } as any, 9),
      ).rejects.toThrow(/mismo mes/);
      expect(db.vendor_support_documents.update).not.toHaveBeenCalled();
      await service.update(7, { issue_date: '2026-06-15' } as any, 9);
      expect(db.vendor_support_documents.update).toHaveBeenCalledTimes(1);
    });

    it('no deja cambiar valores ya contabilizados', async () => {
      const { service, db } = build({ status: 'approved' }, rejected);
      await expect(
        service.update(
          7,
          {
            items: [{ description: 'x', quantity: 1, unit_price: 1 }],
          } as any,
          9,
        ),
      ).rejects.toThrow(/contabilidad/);
      expect(db.vendor_support_documents.update).not.toHaveBeenCalled();
    });

    it.each([
      ['aceptado', { transmission_status: 'accepted' }],
      ['por confirmar', uncertain],
    ])('no deja cambiar uno %s', async (_name, transmission) => {
      const { service } = build({ status: 'approved' }, transmission);
      await expect(
        service.update(7, { vendor_address: 'x' } as any, 9),
      ).rejects.toThrow(/ya no se puede modificar/);
    });
  });

  describe('anular', () => {
    it.each([
      ['aceptado', { transmission_status: 'accepted' }, /nota de ajuste/],
      [
        'en envío',
        { transmission_status: 'submitted', sent_at: new Date() },
        /Se está enviando/,
      ],
      ['por confirmar', uncertain, /No sabemos si la DIAN/],
      ...['98', '66'].map(
        (code): [string, Record<string, unknown>, RegExp] => [
          `con respuesta ${code} de la DIAN`,
          {
            transmission_status: 'rejected',
            provider_response: {
              dian_status_code: code,
              dian_errors: [{ code: 'X', message: 'x' }],
            },
          },
          /No sabemos si la DIAN/,
        ],
      ),
    ])('bloquea uno %s y dice por qué', async (_name, transmission, message) => {
      const { service, db, emitAsync } = build(
        { status: 'approved' },
        transmission,
      );
      await expect(service.void(7, 9)).rejects.toThrow(message);
      expect((await service.findOne(7)).actions.void_blocked_reason).toMatch(
        message,
      );
      expect((await service.findOne(7)).actions.can_correct).toBe(false);
      expect(db.vendor_support_documents.update).not.toHaveBeenCalled();
      expect(emitAsync).not.toHaveBeenCalled();
    });

    it('avisa las declaraciones cerradas que ya la incluyen, sin bloquear', async () => {
      const { service, db } = build({ status: 'approved' }, rejected);
      const closed = [{ id: 4, declaration_type: 'withholding' }];
      db.tax_declaration_drafts.findMany.mockResolvedValue(closed);
      expect((await service.findOne(7)).closed_declarations).toEqual(closed);
      // Las del asiento son las que guarda el pre-cierre de renta.
      expect(
        db.tax_declaration_drafts.findMany.mock.calls[0][0].where,
      ).toEqual({
        organization_id: 1,
        status: { in: ['approved', 'submitted', 'accepted', 'paid'] },
        lines: {
          some: {
            OR: [
              { source_type: 'vendor_support_document', source_id: 7 },
              {
                source_type: 'accounting_entry_line',
                source_id: { in: [61, 62] },
              },
            ],
          },
        },
      });
      expect((await service.void(7, 9)).status).toBe('void');
    });

    it('anula un rechazado, cierra su envío y reversa el asiento', async () => {
      const { service, db, emitAsync } = build({ status: 'approved' }, rejected);
      expect((await service.void(7, 9)).status).toBe('void');
      expect(
        db.fiscal_transmissions.update.mock.calls[0][0].data,
      ).toMatchObject({ transmission_status: 'cancelled' });
      expect(events(emitAsync)).toEqual(['expense.cancelled']);
    });

    it.each([
      ['rechazado', rejected],
      ['sin enviar', null],
      [
        'que no se envió',
        {
          transmission_status: 'error',
          error_code: 'VENDOR_SUPPORT_FISCAL_TRANSMIT_FAILED',
        },
      ],
      [
        'aceptado solo en Sandbox',
        {
          transmission_status: 'accepted',
          provider_response: { environment: 'test' },
        },
      ],
    ])('anula uno pagado %s y reversa también el pago', async (_name, sent) => {
      const { service, emitAsync } = build({ status: 'paid' }, sent);
      expect((await service.findOne(7)).actions.void_blocked_reason).toBeNull();
      expect((await service.void(7, 9)).status).toBe('void');
      expect(emitAsync).toHaveBeenCalledWith(
        'expense.cancelled',
        expect.objectContaining({ support_document_paid: true }),
      );
    });

    it.each([
      ['en producción', { environment: 'production' }],
      ['sin ambiente guardado', {}],
    ])('uno pagado y aceptado %s no se anula', async (_name, response) => {
      const { service, emitAsync } = build(
        { status: 'paid' },
        { transmission_status: 'accepted', provider_response: response },
      );
      await expect(service.void(7, 9)).rejects.toThrow(/nota de ajuste/);
      expect(emitAsync).not.toHaveBeenCalled();
    });

    describe('anulado sin reverso porque el servidor se reinició', () => {
      const OLD = new Date(Date.now() - 10 * 60 * 1000);
      const entries = (...types: string[]) =>
        types.map((type) => ({
          source_id: 7,
          source_type: `vendor_support_document.${type}`,
          status: 'posted',
        }));

      it('lo avisa y repetir la anulación registra el reverso una vez', async () => {
        const { service, db, emitAsync } = build({ status: 'void', updated_at: OLD });
        db.accounting_entries.findMany.mockResolvedValue(entries('approved', 'paid'));
        expect((await service.findOne(7)).actions.can_post_entry).toBe(true);
        emitAsync.mockImplementation(async () => {
          db.accounting_entries.findMany.mockResolvedValue(
            entries('approved', 'paid', 'voided', 'payment_voided'),
          );
          return [];
        });
        await Promise.all([service.void(7, 9), service.void(7, 9)]);
        expect(emitAsync).toHaveBeenCalledTimes(1);
        expect(emitAsync).toHaveBeenCalledWith(
          'expense.cancelled',
          expect.objectContaining({ expense_id: 7, support_document_paid: true }),
        );
        expect((await service.findOne(7)).actions.can_post_entry).toBe(false);
      });

      it('si no se pudo reversar, lo dice', async () => {
        const { service, db } = build({ status: 'void', updated_at: OLD });
        db.accounting_entries.findMany.mockResolvedValue(entries('approved'));
        await expect(service.void(7, 9)).rejects.toThrow(/No se pudo reversar/);
      });

      it.each([
        ['ya reversado', entries('approved', 'voided')],
        ['que nunca se contabilizó', []],
      ])('uno %s no ofrece ni repite nada', async (_name, found) => {
        const { service, db, emitAsync } = build({ status: 'void', updated_at: OLD });
        db.accounting_entries.findMany.mockResolvedValue(found);
        expect((await service.findOne(7)).actions.can_post_entry).toBe(false);
        await service.void(7, 9);
        expect(emitAsync).not.toHaveBeenCalled();
      });
    });

    it('la referencia de uno anulado se puede volver a usar', () => {
      const root = join(__dirname, '../../../../../prisma');
      const sql = readFileSync(
        join(
          root,
          'migrations/20270601090100_vendor_support_document_reference_reuse/migration.sql',
        ),
        'utf8',
      );
      expect(sql).toMatch(
        /CREATE UNIQUE INDEX[^;]*\("organization_id", "vendor_nit", "invoice_number"\)\s*WHERE "status" <> 'void';/,
      );
      expect(sql).toContain(
        'DROP INDEX IF EXISTS "vendor_support_documents_org_nit_invoice_key"',
      );
      // Si el modelo vuelve a declararlo, Prisma recrearía el índice estricto.
      expect(readFileSync(join(root, 'schema.prisma'), 'utf8')).not.toContain(
        '@@unique([organization_id, vendor_nit, invoice_number]',
      );
    });

    it('no reversa un pendiente, que nunca se contabilizó', async () => {
      const { service, emitAsync } = build();
      await service.void(7, 9);
      expect(emitAsync).not.toHaveBeenCalled();
    });
  });
});
