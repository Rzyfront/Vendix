import { mappingConceptLabel } from '../../../store/accounting/account-mappings/account-mapping.service';
import { AccountMappingsService } from './account-mappings.service';

/**
 * r13 H4 — the platform Mapeos screen has no reader, decision or writer of
 * its own: lists and saves go through `AccountMappingService` (the single
 * resolver), with the platform org and no store.
 */
describe('Superadmin AccountMappingsService · delega en AccountMappingService (r13 H4)', () => {
  const ctx = { organization_id: 1, accounting_entity_id: 5 };

  const build = (over: { deleteCount?: number } = {}) => {
    const mappings = {
      getMappings: jest.fn(),
      upsertMapping: jest.fn().mockResolvedValue({ id: 3 }),
      resetMapping: jest.fn().mockResolvedValue(over.deleteCount ?? 1),
    };
    const db = {
      accounting_account_mappings: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
        deleteMany: jest.fn().mockResolvedValue({ count: over.deleteCount ?? 1 }),
      },
      chart_of_accounts: { findMany: jest.fn(), findFirst: jest.fn() },
    };
    const service = new AccountMappingsService(
      { requirePlatformContext: jest.fn().mockResolvedValue(ctx) } as any,
      mappings as any,
    );
    return { service, mappings, db };
  };

  it('lista con getMappings(org, prefijo) sin leer mapeos ni plan por su cuenta', async () => {
    const { service, mappings, db } = build();
    mappings.getMappings.mockResolvedValue([
      {
        mapping_key: 'saas_revenue.revenue',
        account_code: '417005',
        description: 'x',
        source: 'default',
        origin: 'system',
        account_status: 'meaning_mismatch',
        reason_text: 'no corresponde a este concepto',
        is_system_default: true,
      },
    ]);
    const rows = await service.getMappings('saas_');
    expect(mappings.getMappings).toHaveBeenCalledWith(1, 'saas_');
    expect(rows[0]).toMatchObject({
      account_status: 'meaning_mismatch',
      reason_text: 'no corresponde a este concepto',
    });
    expect(rows[0].allowed_prefixes.length).toBeGreaterThan(0);
    expect(db.accounting_account_mappings.findMany).not.toHaveBeenCalled();
    expect(db.chart_of_accounts.findMany).not.toHaveBeenCalled();
  });

  /**
   * L13 — Como administrador de la plataforma, en Mapeos quiero ver el concepto
   * («Evento · rol») y el nombre de la cuenta por separado: `description` ya no
   * puede significar a veces una cosa y a veces la otra.
   */
  it('devuelve concept_label y account_name en campos separados, sin cambiar description', async () => {
    const { service, mappings } = build();
    mappings.getMappings.mockResolvedValue([
      {
        mapping_key: 'saas_revenue.revenue',
        account_code: '413595',
        description: 'Otros ingresos',
        plan_account_name: 'Otros ingresos',
        source: 'organization',
        origin: 'user',
        account_status: 'ok',
        is_system_default: false,
      },
      {
        mapping_key: 'saas_bad_debt.expense',
        account_code: '529595',
        description: 'Deterioro de cartera SaaS',
        source: 'default',
        origin: 'system',
        account_status: 'missing',
        is_system_default: true,
      },
    ]);
    const rows = await service.getMappings('saas_');
    expect(rows[0].concept_label).toBe(mappingConceptLabel('saas_revenue.revenue'));
    expect(rows[0].concept_label).toContain(' · ');
    expect(rows[0].account_name).toBe('Otros ingresos');
    expect(rows[0].description).toBe('Otros ingresos');
    // Default row: description keeps the concept text, no plan account → null.
    expect(rows[1].concept_label).toBe(mappingConceptLabel('saas_bad_debt.expense'));
    expect(rows[1].account_name).toBeNull();
    expect(rows[1].description).toBe('Deterioro de cartera SaaS');
    expect(Object.keys(rows[0])).toEqual(
      expect.arrayContaining(['mapping_key', 'account_code', 'description', 'concept_label', 'account_name', 'allowed_prefixes']),
    );
  });

  it('conserva follows_key y follows_label de los miembros de un grupo de saldo', async () => {
    const { service, mappings } = build();
    mappings.getMappings.mockResolvedValue([
      {
        mapping_key: 'payment.received.accounts_receivable',
        account_code: '130505',
        description: 'x',
        source: 'default',
        origin: 'system',
        account_status: 'ok',
        is_system_default: true,
        follows_key: 'invoice.validated.accounts_receivable',
        follows_label: 'Factura validada · Cuentas por cobrar',
      },
    ]);
    const [row] = await service.getMappings();
    expect(row).toMatchObject({
      follows_key: 'invoice.validated.accounts_receivable',
      follows_label: 'Factura validada · Cuentas por cobrar',
    });
  });

  it('guarda con upsertMapping(org, llave, cuenta, sin tienda, user)', async () => {
    const { service, mappings, db } = build();
    await service.setOverride('saas_refund.revenue', 9);
    expect(mappings.upsertMapping).toHaveBeenCalledWith(
      1,
      'saas_refund.revenue',
      9,
      undefined,
      'user',
    );
    expect(db.accounting_account_mappings.findFirst).not.toHaveBeenCalled();
  });

  it('propaga el rechazo del servicio único (cuenta no válida) sin guardar', async () => {
    const { service, mappings } = build();
    mappings.upsertMapping.mockRejectedValue({ errorCode: 'ACC_MAPPING_001' });
    await expect(service.setOverride('saas_refund.revenue', 8)).rejects.toMatchObject({
      errorCode: 'ACC_MAPPING_001',
    });
  });

  it('restablecer delega en resetMapping(org, llave) sin borrar por su cuenta', async () => {
    const { service, mappings, db } = build();
    await expect(service.resetOverride('saas_refund.revenue')).resolves.toEqual({
      mapping_key: 'saas_refund.revenue',
      reset: true,
    });
    expect(mappings.resetMapping).toHaveBeenCalledWith(1, 'saas_refund.revenue');
    expect(db.accounting_account_mappings.deleteMany).not.toHaveBeenCalled();
  });

  it('restablecer una llave sin cuenta guardada da SYS_NOT_FOUND_001', async () => {
    const { service } = build({ deleteCount: 0 });
    await expect(service.resetOverride('saas_refund.revenue')).rejects.toMatchObject({
      errorCode: 'SYS_NOT_FOUND_001',
    });
  });
});
