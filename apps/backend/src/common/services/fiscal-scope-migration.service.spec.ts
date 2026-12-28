import {
  FiscalScopeMigrationService,
  startOfCurrentMonthBogota,
  startOfNextMonthBogota,
} from './fiscal-scope-migration.service';

describe('FiscalScopeMigrationService', () => {
  /** Tablas que lee el traslado (QUI-1451), sin nada habilitado. */
  const nothingToTransfer = () => ({
    stores: { findMany: jest.fn().mockResolvedValue([]) },
    accounting_entities: { findMany: jest.fn().mockResolvedValue([]) },
    invoice_resolutions: { findMany: jest.fn().mockResolvedValue([]) },
    dian_configurations: { findMany: jest.fn().mockResolvedValue([]) },
    chart_of_accounts: { findFirst: jest.fn().mockResolvedValue(null) },
    accounting_entries: {
      findFirst: jest.fn().mockResolvedValue(null),
      aggregate: jest.fn().mockResolvedValue({ _sum: { total_debit: null } }),
    },
    document_reception_email_inboxes: { findFirst: jest.fn().mockResolvedValue(null) },
    document_reception_connections: { findFirst: jest.fn().mockResolvedValue(null) },
    received_buyer_event_enablements: { findFirst: jest.fn().mockResolvedValue(null) },
  });

  const createService = (client: any) =>
    new FiscalScopeMigrationService(
      // Volver a «por tienda» también mira si quedan anticipos sin cruzar.
      {
        withoutScope: () => ({
          accounting_entries: nothingToTransfer().accounting_entries,
          ...client,
        }),
      } as any,
      { invalidateFiscalScopeCache: jest.fn() } as any,
      { log: jest.fn() } as any,
    );

  it('blocks fiscal ORGANIZATION when operating scope is STORE', async () => {
    const client = {
      organizations: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          fiscal_scope: 'STORE',
          operating_scope: 'STORE',
          account_type: 'SINGLE_STORE',
        }),
      },
      ...nothingToTransfer(),
      invoices: { count: jest.fn().mockResolvedValue(0) },
      fiscal_periods: { count: jest.fn().mockResolvedValue(0) },
      accounting_entry_failures: { count: jest.fn().mockResolvedValue(0) },
      payroll_runs: { count: jest.fn().mockResolvedValue(0) },
      payroll_settlements: { count: jest.fn().mockResolvedValue(0) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ count: 0 }]),
    };
    const service = createService(client);

    const preview = await service.proposeChange(1, 'ORGANIZATION', 10);

    expect(preview.can_apply).toBe(false);
    expect(preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'FISCAL_SCOPE_INVALID_COMBINATION',
        }),
      ]),
    );
  });

  it('returns DIAN and period blockers when separating consolidated fiscal scope', async () => {
    const count = jest
      .fn()
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1);
    const client = {
      organizations: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          fiscal_scope: 'ORGANIZATION',
          operating_scope: 'ORGANIZATION',
          account_type: 'MULTI_STORE_ORG',
        }),
      },
      invoices: { count },
      fiscal_periods: { count: jest.fn().mockResolvedValue(1) },
      stores: {
        findMany: jest.fn().mockResolvedValue([
          { id: 10, name: 'A', tax_id: '900123456' },
          { id: 20, name: 'B', tax_id: null },
        ]),
      },
      dian_configurations: {
        findMany: jest.fn().mockResolvedValue([{ store_id: 10 }]),
      },
      accounting_entry_failures: { count: jest.fn().mockResolvedValue(0) },
      invoice_resolutions: { findMany: jest.fn().mockResolvedValue([]) },
      consolidation_sessions: { count: jest.fn().mockResolvedValue(0) },
      intercompany_transactions: { count: jest.fn().mockResolvedValue(0) },
      payroll_runs: { count: jest.fn().mockResolvedValue(0) },
      payroll_settlements: { count: jest.fn().mockResolvedValue(0) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ count: 0 }]),
    };
    const service = createService(client);

    const preview = await service.proposeChange(1, 'STORE', 10);

    expect(preview.can_apply).toBe(false);
    expect(preview.blockers.map((b) => b.code)).toEqual(
      expect.arrayContaining([
        'FISCAL_SCOPE_PENDING_INVOICES',
        'FISCAL_SCOPE_PENDING_DIAN_RESPONSE',
        'FISCAL_SCOPE_OPEN_PERIODS',
        'FISCAL_SCOPE_MISSING_DIAN_CONFIG',
        'FISCAL_SCOPE_MISSING_TAX_ID',
      ]),
    );
  });

  describe('F8 · DT-79 (Q42): cambio solo al inicio de un periodo', () => {
    const upClient = (overrides: Record<string, any> = {}) => ({
      organizations: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          fiscal_scope: 'STORE',
          operating_scope: 'ORGANIZATION',
          account_type: 'MULTI_STORE_ORG',
        }),
      },
      ...nothingToTransfer(),
      invoices: { count: jest.fn().mockResolvedValue(0) },
      fiscal_periods: { count: jest.fn().mockResolvedValue(0) },
      accounting_entry_failures: { count: jest.fn().mockResolvedValue(0) },
      payroll_runs: { count: jest.fn().mockResolvedValue(0) },
      payroll_settlements: { count: jest.fn().mockResolvedValue(0) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ count: 0 }]),
      ...overrides,
    });

    it('al inicio del periodo y sin pendientes, de tienda a organización se puede, con aviso de la numeración por tienda', async () => {
      const client = upClient();
      const preview = await createService(client).proposeChange(1, 'ORGANIZATION', 10);

      expect(preview.blockers).toEqual([]);
      expect(preview.can_apply).toBe(true);
      expect(preview.warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            'Cada tienda factura solo con su propia numeración',
          ),
        ]),
      );
      const where = client.invoices.count.mock.calls[0][0].where;
      expect(where).toEqual({
        organization_id: 1,
        status: { not: 'draft' },
        OR: [
          { issue_date: { gte: startOfCurrentMonthBogota(new Date()) } },
          // Un documento del día 1 guardado sin hora también cuenta.
          { issue_date: new Date(`${startOfCurrentMonthBogota(new Date()).toISOString().slice(0, 10)}T00:00:00.000Z`) },
        ],
      });
    });

    it('con documentos emitidos este mes, meses anteriores abiertos y asientos pendientes, bloquea con cada motivo', async () => {
      const client = upClient({
        invoices: { count: jest.fn().mockResolvedValue(3) },
        fiscal_periods: {
          count: jest.fn().mockResolvedValue(2),
          findMany: jest.fn().mockResolvedValue([
            { accounting_entity: { store: { name: 'Sur' } } },
          ]),
        },
        accounting_entry_failures: {
          count: jest.fn().mockResolvedValue(4),
          findMany: jest.fn().mockResolvedValue([{ store_id: 10 }]),
        },
        stores: {
          findMany: jest.fn(async ({ where }: any) =>
            where.id ? [{ name: 'Norte' }] : [],
          ),
        },
      });
      const preview = await createService(client).proposeChange(1, 'ORGANIZATION', 10);

      expect(preview.can_apply).toBe(false);
      expect(preview.blockers.map((b) => b.code)).toEqual([
        'FISCAL_SCOPE_NOT_PERIOD_START',
        'FISCAL_SCOPE_PREVIOUS_PERIODS_OPEN',
        'FISCAL_SCOPE_PENDING_ACCOUNTING_ENTRIES',
      ]);
      expect(preview.blockers[0].message).toContain(
        'solo se cambia al inicio de un periodo',
      );
      expect(preview.blockers[0].message).toContain('Déjalo programado');
      expect(preview.blockers[1].message).toContain('contabilidad de «Sur»');
      expect(preview.blockers[2].message).toContain('en «Norte»');
      expect(client.fiscal_periods.count.mock.calls[0][0].where).toEqual({
        organization_id: 1,
        status: { in: ['open', 'closing'] },
        end_date: { lt: startOfCurrentMonthBogota(new Date()) },
        // El libro de la organización todavía no es el vigente: no frena.
        NOT: { accounting_entity: { store_id: null } },
      });
    });

    it('un aviso no frena solo si se comprueba que no hay asiento por hacer; la tienda sale de la misma lista', async () => {
      const failures = [
        { id: 1, store_id: 10, error_message: 'SKIPPED_ORIGIN_UNPOSTED: sin origen' },
        { id: 2, store_id: 10, error_message: 'SKIPPED_SALE_COST_NOT_BOOKED: sin costo' },
        { id: 3, store_id: 10, error_message: 'DETECTED_TAX_MISMATCH: el asiento ya existe' },
      ];
      const matches = (row: any, where: any): boolean =>
        !row.error_message.startsWith(where.NOT?.error_message.startsWith) &&
        !where.id?.notIn.includes(row.id) &&
        (where.OR?.some((c: any) => row.error_message.startsWith(c.error_message.startsWith)) ?? true);
      const client = upClient({
        accounting_entry_failures: {
          count: jest.fn(async ({ where }: any) => failures.filter((r) => matches(r, where)).length),
          findMany: jest.fn(async ({ where, take }: any) => failures.filter((r) => matches(r, where)).slice(0, take)),
        },
      });
      const can_post = new Map<number, boolean | Error>();
      const noticeCanPost = jest.fn(async ({ id }: any) => {
        const answer = can_post.get(id) ?? false;
        if (answer instanceof Error) throw answer;
        return answer;
      });
      const pending = async () => {
        const service = new FiscalScopeMigrationService(
          { withoutScope: () => client } as any,
          { invalidateFiscalScopeCache: jest.fn() } as any,
          { log: jest.fn() } as any,
          undefined,
          undefined,
          { get: () => ({ noticeCanPost }) } as any,
        );
        const { blockers } = await service.proposeChange(1, 'ORGANIZATION', 10);
        return blockers.map(({ code, details }: any) => [code, details.count]);
      };
      const blocks = (count: number) => [['FISCAL_SCOPE_PENDING_ACCOUNTING_ENTRIES', count]];

      expect(await pending()).toEqual([]);
      // Su origen ya entró o está pendiente.
      can_post.set(1, true);
      expect(await pending()).toEqual(blocks(1));
      // La comprobación falló.
      can_post.set(2, new Error('sin conexión'));
      expect(await pending()).toEqual(blocks(2));
      // Los demás motivos ni se comprueban: siempre frenan.
      failures.push(
        { id: 4, store_id: 10, error_message: 'SKIPPED_FLOW_DISABLED: la nómina contable está apagada' },
        { id: 5, store_id: 10, error_message: 'Cuenta contable no encontrada' },
      );
      expect(await pending()).toEqual(blocks(4));
      expect(noticeCanPost.mock.calls.map(([row]) => row.id)).not.toContain(4);
      // Se comprueban 500 como máximo; los que pasan de ahí frenan sin comprobarse.
      can_post.clear();
      failures.length = 0;
      failures.push(
        ...Array.from({ length: 503 }, (_, i) => ({ id: i + 1, store_id: 10, error_message: 'SKIPPED_ORIGIN_UNPOSTED: sin origen' })),
      );
      noticeCanPost.mockClear();
      expect(await pending()).toEqual(blocks(3));
      expect(noticeCanPost).toHaveBeenCalledTimes(500);
    });

    it('si solo lo impide la fecha, ofrece dejarlo listo para el primer día del mes siguiente', async () => {
      const client = upClient({
        invoices: { count: jest.fn().mockResolvedValue(3) },
        fiscal_periods: {
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue([]),
        },
      });
      const preview = await createService(client).proposeChange(1, 'ORGANIZATION', 10);
      expect(preview.can_apply).toBe(false);
      expect(preview.schedulable_for).toBe(startOfNextMonthBogota(new Date()));
    });

    it('con retenciones sin registrar dice desde el comienzo que no se puede, ni programado', async () => {
      const client = upClient({
        invoices: { count: jest.fn().mockResolvedValue(3) },
        $queryRawUnsafe: jest.fn().mockResolvedValue([{ count: 2 }]),
      });
      const preview = await createService(client).proposeChange(1, 'ORGANIZATION', 10);
      expect(preview.can_apply).toBe(false);
      expect(preview.schedulable_for).toBeNull();
      const message = (code: string) =>
        preview.blockers.find((b) => b.code === code)!.message;
      expect(message('FISCAL_SCOPE_PENDING_WITHHOLDINGS')).toContain('ni dejándolo programado');
      expect(message('FISCAL_SCOPE_NOT_PERIOD_START')).not.toContain('Déjalo programado');
    });

    it('no ofrece programar si el cambio se puede hacer hoy', async () => {
      const preview = await createService(upClient()).proposeChange(1, 'ORGANIZATION', 10);
      expect(preview.schedulable_for).toBeNull();
    });

    it('el mes siguiente cruza bien el año', () => {
      expect(startOfNextMonthBogota(new Date('2026-12-15T12:00:00Z'))).toBe('2027-01-01');
      expect(startOfNextMonthBogota(new Date('2027-01-01T03:00:00Z'))).toBe('2027-01-01');
    });

    const downClient = (resolutions: any[]) => ({
      organizations: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          fiscal_scope: 'ORGANIZATION',
          operating_scope: 'ORGANIZATION',
          account_type: 'MULTI_STORE_ORG',
        }),
      },
      invoices: { count: jest.fn().mockResolvedValue(0) },
      fiscal_periods: { count: jest.fn().mockResolvedValue(0) },
      accounting_entry_failures: { count: jest.fn().mockResolvedValue(0) },
      invoice_resolutions: { findMany: jest.fn().mockResolvedValue(resolutions) },
      stores: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 10, name: 'Norte', tax_id: '900123456' }]),
      },
      dian_configurations: {
        findMany: jest.fn().mockResolvedValue([{ store_id: 10 }]),
      },
      consolidation_sessions: { count: jest.fn().mockResolvedValue(0) },
      intercompany_transactions: { count: jest.fn().mockResolvedValue(0) },
      payroll_runs: { count: jest.fn().mockResolvedValue(0) },
      payroll_settlements: { count: jest.fn().mockResolvedValue(0) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ count: 0 }]),
    });

    it('de organización a tienda bloquea si hay resoluciones asignadas con numeración usada', async () => {
      const client = downClient([
        { prefix: 'FE', current_number: 37, range_from: 1 },
        { prefix: 'TB', current_number: 0, range_from: 1 },
      ]);
      const preview = await createService(client).proposeChange(1, 'STORE', 10);

      const blocker = preview.blockers.find(
        (b) => b.code === 'FISCAL_SCOPE_ASSIGNED_RESOLUTIONS_IN_USE',
      )!;
      expect(blocker.message).toBe(
        'Tienes 1 resoluciones asignadas a establecimientos con numeración usada; archívalas o solicita nuevas resoluciones para cada tienda antes de cambiar de modo',
      );
      expect(blocker.details.prefixes).toEqual(['FE']);
      expect(client.invoice_resolutions.findMany.mock.calls[0][0].where).toEqual({
        organization_id: 1,
        archived_at: null,
        establishments: { some: {} },
      });
      expect(preview.can_apply).toBe(false);
    });

    it('de organización a tienda con asignaciones sin numeración usada no bloquea por eso', async () => {
      const client = downClient([{ prefix: 'TB', current_number: 0, range_from: 1 }]);
      const preview = await createService(client).proposeChange(1, 'STORE', 10);

      expect(preview.blockers).toEqual([]);
      expect(preview.can_apply).toBe(true);
      // Un mes abierto en el libro de una tienda se cierra después: aquí no se ve.
      expect(
        client.fiscal_periods.count.mock.calls.map(
          ([{ where }]: any) => where.NOT ?? where.accounting_entity,
        ),
      ).toEqual([
        { store_id: null },
        { accounting_entity: { store_id: { not: null } } },
      ]);
    });

    // QUI-1400 · Como dueño de varias tiendas, quiero volver a la contabilidad
    // por tienda aunque haya traslados entre ellas: su saldo no se cierra en
    // Consolidación. Los de una consolidación sí siguen bloqueando.
    it.each([
      ['stock_transfer', true],
      ['consolidation', false],
    ])('un saldo abierto de origen %s: ¿deja volver a tienda? %s', async (origin, can_apply) => {
      const client = downClient([]);
      client.intercompany_transactions.count.mockImplementation(async ({ where }: any) =>
        where.origin?.not === origin ? 0 : 1,
      );
      const preview = await createService(client).proposeChange(1, 'STORE', 10);
      expect(preview.can_apply).toBe(can_apply);
      expect(preview.blockers.map((b) => b.code)).toEqual(
        can_apply ? [] : ['FISCAL_SCOPE_OPEN_INTERCOMPANY'],
      );
    });

    describe('applyChange con force=true (P1-1)', () => {
      const applyTx = (opts: {
        resolutions?: any[];
        documentsThisMonth?: number;
        pendingInvoices?: number;
        noActiveStores?: boolean;
      }) => {
        const invoicesCount = jest.fn(async ({ where }: any) =>
          where.OR
            ? opts.documentsThisMonth ?? 0
            : where.send_status?.in
              ? opts.pendingInvoices ?? 0
              : 0,
        );
        const tx: any = {
          ...downClient(opts.resolutions ?? []),
          invoices: { count: invoicesCount },
          $executeRawUnsafe: jest.fn(),
          $queryRawUnsafe: jest.fn(async (sql: string) =>
            sql.includes('FOR UPDATE')
              ? [
                  {
                    id: 1,
                    fiscal_scope: 'ORGANIZATION',
                    operating_scope: 'ORGANIZATION',
                    account_type: 'MULTI_STORE_ORG',
                    is_platform: false,
                  },
                ]
              : [{ count: 0 }],
          ),
          organizations: { update: jest.fn() },
          fiscal_scope_scheduled_changes: {
            updateMany: jest.fn().mockResolvedValue({ count: 0 }),
          },
          fiscal_scope_audit_log: {
            create: jest
              .fn()
              .mockResolvedValue({ id: 99, changed_at: new Date() }),
          },
        };
        // Sin tiendas activas `applyDownMutations` no muta nada más.
        if (opts.noActiveStores) tx.stores.findMany = jest.fn().mockResolvedValue([]);
        const service = new FiscalScopeMigrationService(
          { $transaction: (cb: any) => cb(tx) } as any,
          { invalidateFiscalScopeCache: jest.fn() } as any,
          { log: jest.fn() } as any,
        );
        return { tx, service };
      };
      const REASON = 'Cambio solicitado por contabilidad';

      it('con resoluciones asignadas con numeración usada, forzar no pasa y no cambia el modo', async () => {
        const { tx, service } = applyTx({
          resolutions: [{ prefix: 'FE', current_number: 37, range_from: 1 }],
        });

        await expect(
          service.applyChange(1, 'STORE', 10, REASON, true),
        ).rejects.toMatchObject({
          response: {
            code: 'FISCAL_SCOPE_CHANGE_BLOCKED',
            blockers: [
              expect.objectContaining({
                code: 'FISCAL_SCOPE_ASSIGNED_RESOLUTIONS_IN_USE',
              }),
            ],
          },
        });
        expect(tx.organizations.update).not.toHaveBeenCalled();
        expect(tx.fiscal_scope_audit_log.create).not.toHaveBeenCalled();
      });

      it('a mitad de periodo (ya hay documentos este mes), forzar no pasa', async () => {
        const { tx, service } = applyTx({ documentsThisMonth: 5 });

        await expect(
          service.applyChange(1, 'STORE', 10, REASON, true),
        ).rejects.toMatchObject({
          response: {
            code: 'FISCAL_SCOPE_CHANGE_BLOCKED',
            blockers: [
              expect.objectContaining({ code: 'FISCAL_SCOPE_NOT_PERIOD_START' }),
            ],
          },
        });
        expect(tx.organizations.update).not.toHaveBeenCalled();
      });

      it('un bloqueo que no es de DT-79 se sigue pudiendo forzar y queda auditado', async () => {
        const { tx, service } = applyTx({ pendingInvoices: 2, noActiveStores: true });

        const result = await service.applyChange(1, 'STORE', 10, REASON, true);

        expect(result.forced).toBe(true);
        const snapshot =
          tx.fiscal_scope_audit_log.create.mock.calls[0][0].data.blocker_snapshot;
        expect(snapshot.map((b: any) => b.code)).toEqual([
          'FISCAL_SCOPE_PENDING_INVOICES',
          'FISCAL_SCOPE_NO_ACTIVE_STORES',
        ]);
        expect(tx.organizations.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ fiscal_scope: 'STORE' }),
          }),
        );
      });
    });

    it('el mes se cuenta en hora de Colombia', () => {
      // 31-dic 22:00 en Bogotá sigue siendo diciembre.
      expect(
        startOfCurrentMonthBogota(new Date('2027-01-01T03:00:00Z')).toISOString(),
      ).toBe('2026-12-01T05:00:00.000Z');
      expect(
        startOfCurrentMonthBogota(new Date('2027-01-01T05:00:00Z')).toISOString(),
      ).toBe('2027-01-01T05:00:00.000Z');
    });
  });
});
