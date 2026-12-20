import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { ReceivedDocumentsContext, ReceivedDocumentsService } from '../received-documents.service';
import { ReceivedBuyerEventEnablementService } from './received-buyer-event-enablement.service';

describe('ReceivedBuyerEventEnablementService', () => {
  const context: ReceivedDocumentsContext = { organization_id: 5, accounting_entity_id: 7, store_id: 11, is_organization: false };
  const validRow = () => ({
    organization_id: 5, accounting_entity_id: 7, status: 'verified', event_codes: ['030', '031'], verification_source: 'test_set',
    software_id_snapshot: 'software-id', certificate_fingerprint_snapshot: 'fingerprint',
    verified_by_user_id: 9, verified_at: new Date(),
    dian_configuration: { organization_id: 5, accounting_entity_id: 7, configuration_type: 'invoicing', operation_mode: 'own_software', environment: 'production', enablement_status: 'enabled', software_id: 'software-id', certificate_fingerprint: 'fingerprint', certificate_s3_key: 'secret-cert-key', certificate_password_encrypted: 'secret-password', certificate_kms_key_id: null, certificate_expiry: new Date(Date.now() + 86400000), nit: '900123456-8', nit_dv: '8' },
    evidence: { organization_id: 5, accounting_entity_id: 7, evidence_type: 'test_set', storage_key: 'secret-evidence-key', content_hash: null },
  });
  let findEnablement: jest.Mock;
  let db: { received_buyer_event_enablements: { findFirst: jest.Mock }; accounting_entities: { findFirst: jest.Mock }; stores: { findFirst: jest.Mock } };
  let findEntity: jest.Mock;
  let findStore: jest.Mock;
  let assertContext: jest.Mock;
  let service: ReceivedBuyerEventEnablementService;

  beforeEach(() => {
    findEnablement = jest.fn().mockResolvedValue(validRow());
    findEntity = jest.fn().mockResolvedValue({ fiscal_scope: 'STORE', store_id: 11 });
    // C7c: el NIT sale de la identidad fiscal de la tienda, no de accounting_entities.tax_id.
    findStore = jest.fn().mockResolvedValue({ tax_id: '900123456', nit_type: null, store_settings: null });
    assertContext = jest.fn().mockResolvedValue(undefined);
    db = { received_buyer_event_enablements: { findFirst: findEnablement }, accounting_entities: { findFirst: findEntity }, stores: { findFirst: findStore } };
    service = new ReceivedBuyerEventEnablementService(
      { withoutScope: jest.fn().mockReturnValue(db) } as unknown as GlobalPrismaService,
      { assertContext } as unknown as ReceivedDocumentsService,
    );
  });

  describe('listOptions', () => {
    it('scopes both eligible lists to the context and returns only safe projections with bounded pagination', async () => {
      const configs = { findMany: jest.fn().mockResolvedValue([{ id: 2, name: 'DIAN', environment: 'test', enablement_status: 'testing', certificate_s3_key: 'secret-cert', certificate_password_encrypted: 'secret-password', software_id: 'secret-software' }]) };
      const fiscal = { findMany: jest.fn().mockResolvedValue([{ id: 3, evidence_type: 'test_set', created_at: new Date(), storage_key: 'secret-key', content_hash: null }]), count: jest.fn().mockResolvedValue(1) };
      const scopedDb = { dian_configurations: configs, fiscal_evidences: fiscal };
      const scopedService = new ReceivedBuyerEventEnablementService({ withoutScope: jest.fn().mockReturnValue(scopedDb) } as unknown as GlobalPrismaService, { assertContext } as unknown as ReceivedDocumentsService);
      const result = await scopedService.listOptions(context, { page: 2, limit: 10 });
      expect(configs.findMany.mock.calls[0][0].where).toEqual({ organization_id: 5, accounting_entity_id: 7, configuration_type: 'invoicing', operation_mode: 'own_software', environment: { in: ['test', 'production'] } });
      expect(fiscal.findMany.mock.calls[0][0]).toMatchObject({ where: { organization_id: 5, accounting_entity_id: 7, evidence_type: { in: ['test_set', 'dian_response', 'manual_support', 'approval_record'] } }, skip: 10, take: 10, orderBy: [{ created_at: 'desc' }, { id: 'desc' }] });
      expect(configs.findMany.mock.calls[0][0].take).toBe(101);
      expect(result).toMatchObject({ dian_configurations: [{ id: 2, name: 'DIAN', environment: 'test', enablement_status: 'testing', has_certificate: true, has_software_id: true }], configurations_truncated: false, evidence: [{ id: 3, evidence_type: 'test_set', has_artifact: true }], total: 1, page: 2, limit: 10 });
      expect(JSON.stringify(result)).not.toMatch(/secret-cert|secret-password|secret-software|secret-key|content_hash|storage_key/i);
    });
    it('defaults pagination and rejects out-of-bound paging before database reads', async () => {
      const configs = { findMany: jest.fn().mockResolvedValue([]) };
      const fiscal = { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) };
      const scopedService = new ReceivedBuyerEventEnablementService({ withoutScope: jest.fn().mockReturnValue({ dian_configurations: configs, fiscal_evidences: fiscal }) } as unknown as GlobalPrismaService, { assertContext } as unknown as ReceivedDocumentsService);
      await expect(scopedService.listOptions(context)).resolves.toMatchObject({ total: 0, page: 1, limit: 25 });
      await expect(scopedService.listOptions(context, { limit: 101 })).rejects.toBeInstanceOf(BadRequestException);
    });
    it('caps the configuration list at 100, signals truncation and requires both certificate credentials', async () => {
      const rows = Array.from({ length: 101 }, (_, index) => ({ id: index + 1, name: `DIAN ${index + 1}`, environment: 'production', enablement_status: 'enabled', certificate_s3_key: 'secret-key', certificate_password_encrypted: index === 0 ? null : 'secret-password', software_id: 'secret-software' }));
      const configs = { findMany: jest.fn().mockResolvedValue(rows) };
      const fiscal = { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) };
      const scopedService = new ReceivedBuyerEventEnablementService({ withoutScope: jest.fn().mockReturnValue({ dian_configurations: configs, fiscal_evidences: fiscal }) } as unknown as GlobalPrismaService, { assertContext } as unknown as ReceivedDocumentsService);
      const result = await scopedService.listOptions(context);
      expect(configs.findMany.mock.calls[0][0].take).toBe(101);
      expect(result.dian_configurations).toHaveLength(100);
      expect(result.configurations_truncated).toBe(true);
      expect(result.dian_configurations[0].has_certificate).toBe(false);
      expect(result.dian_configurations[1].has_certificate).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/secret-key|secret-password|secret-software|certificate_password_encrypted/i);
    });
  });

  describe('platform queue', () => {
    const platformRow = () => ({ id: 8, organization_id: 5, accounting_entity_id: 7, status: 'testing', version: 2, event_codes: ['030'], dian_configuration_id: 20, evidence_id: 30, verified_at: null, created_at: new Date(), updated_at: new Date(), organization: { name: 'Acme', slug: 'acme' }, accounting_entity: { name: 'Acme fiscal', legal_name: null, tax_id: '900123456-8', is_active: true, fiscal_scope: 'STORE', store_id: 11 }, dian_configuration: { name: 'DIAN', configuration_type: 'invoicing', operation_mode: 'own_software', environment: 'production', enablement_status: 'enabled', certificate_expiry: null, certificate_s3_key: 'secret-cert-key', certificate_password_encrypted: 'secret-password', software_id: 'secret-software' }, evidence: { evidence_type: 'test_set', created_at: new Date(), storage_key: 'secret-evidence-key', content_hash: 'secret-hash' } });

    it('filters, counts, paginates, orders and returns only a safe cross-tenant projection', async () => {
      const findMany = jest.fn().mockResolvedValue([platformRow()]);
      const count = jest.fn().mockResolvedValue(11);
      const platformService = new ReceivedBuyerEventEnablementService({ withoutScope: jest.fn().mockReturnValue({ received_buyer_event_enablements: { findMany, count } }) } as unknown as GlobalPrismaService, { assertContext } as unknown as ReceivedDocumentsService);
      const result = await platformService.listForPlatform({ page: 2, limit: 5, search: ' acme ', status: 'testing' });
      const query = findMany.mock.calls[0][0];
      expect(query.where).toEqual({ status: 'testing', OR: [
        { organization: { is: { name: { contains: 'acme', mode: 'insensitive' } } } },
        { organization: { is: { slug: { contains: 'acme', mode: 'insensitive' } } } },
        { accounting_entity: { is: { tax_id: { contains: 'acme', mode: 'insensitive' } } } },
      ] });
      expect(count).toHaveBeenCalledWith({ where: query.where });
      expect(query).toMatchObject({ skip: 5, take: 5, orderBy: [{ updated_at: 'desc' }, { id: 'desc' }] });
      expect(query.select).toMatchObject({ organization: { select: { name: true, slug: true } }, accounting_entity: { select: { tax_id: true } } });
      expect(query.select.dian_configuration).toMatchObject({ select: { certificate_s3_key: true, certificate_password_encrypted: true, software_id: true } });
      expect(query.select.evidence).toMatchObject({ select: { storage_key: true, content_hash: true } });
      expect(JSON.stringify(query.select)).not.toMatch(/software_id_snapshot|certificate_fingerprint|verified_by_user_id|certificate_fingerprint|certificate_kms_key_id/);
      expect(result).toMatchObject({ page: 2, limit: 5, total: 11, items: [{ id: 8, organization: { slug: 'acme' }, dian_configuration: { has_certificate: true, has_software_id: true }, evidence: { has_artifact: true } }] });
      expect(JSON.stringify(result)).not.toMatch(/secret-cert-key|secret-password|secret-software|secret-evidence-key|secret-hash|certificate_fingerprint/);
    });

    it('defaults to testing and rejects invalid platform pagination/search/status', async () => {
      const findMany = jest.fn().mockResolvedValue([]);
      const count = jest.fn().mockResolvedValue(0);
      const platformService = new ReceivedBuyerEventEnablementService({ withoutScope: jest.fn().mockReturnValue({ received_buyer_event_enablements: { findMany, count } }) } as unknown as GlobalPrismaService, { assertContext } as unknown as ReceivedDocumentsService);
      await expect(platformService.listForPlatform()).resolves.toMatchObject({ page: 1, limit: 25, total: 0 });
      expect(findMany.mock.calls[0][0].where).toEqual({ status: 'testing' });
      await expect(platformService.listForPlatform({ page: 0 })).rejects.toBeInstanceOf(BadRequestException);
      await expect(platformService.listForPlatform({ limit: 101 })).rejects.toBeInstanceOf(BadRequestException);
      await expect(platformService.listForPlatform({ status: 'not_started' as any })).rejects.toBeInstanceOf(BadRequestException);
      await expect(platformService.listForPlatform({ search: 'x'.repeat(101) })).rejects.toBeInstanceOf(BadRequestException);
      await expect(platformService.listForPlatform({ search: 42 as never })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('scopes detail by both tenant IDs and returns 404 when the pair is absent', async () => {
      const findFirst = jest.fn().mockResolvedValue(platformRow());
      const platformService = new ReceivedBuyerEventEnablementService({ withoutScope: jest.fn().mockReturnValue({ received_buyer_event_enablements: { findFirst } }) } as unknown as GlobalPrismaService, { assertContext } as unknown as ReceivedDocumentsService);
      await platformService.getPlatformDetail(5, 7);
      expect(findFirst.mock.calls[0][0].where).toEqual({ organization_id: 5, accounting_entity_id: 7 });
      findFirst.mockResolvedValue(null);
      await expect(platformService.getPlatformDetail(5, 8)).rejects.toMatchObject({ status: 404 });
    });
  });

  it('fails closed for missing activation without writes', async () => {
    findEnablement.mockResolvedValue(null);
    expect(await service.getReadiness(context, '030')).toEqual({ status: 'not_started', ready: false, blockers: ['not_configured'], event_codes: [] });
    expect(findEntity).not.toHaveBeenCalled();
    expect(findEnablement.mock.calls[0][0].where).toEqual({ organization_id: 5, accounting_entity_id: 7 });
    expect(Object.keys(findEnablement.mock.calls[0][0])).toEqual(['where', 'select']);
  });

  it('returns ready only when verified evidence, exact fiscal entity, certificate and event all match', async () => {
    const result = await service.getReadiness(context, '030');
    expect(result).toEqual({ status: 'verified', ready: true, blockers: [], event_codes: ['030', '031'] });
    expect(assertContext).toHaveBeenCalledWith(context);
    expect(findEntity).toHaveBeenCalledWith({ where: { id: 7, organization_id: 5, is_active: true }, select: { fiscal_scope: true, store_id: true } });
    expect(JSON.stringify(result)).not.toMatch(/secret-cert-key|secret-password|software-id|fingerprint\":/i);
  });

  it('fails closed when linked config or evidence belong to another tenant/entity', async () => {
    const row = validRow();
    row.dian_configuration.organization_id = 99;
    row.evidence.accounting_entity_id = 88;
    findEnablement.mockResolvedValue(row);
    const result = await service.getReadiness(context, '030');
    expect(result.ready).toBe(false);
    expect(result.blockers).toEqual(expect.arrayContaining(['configuration_missing', 'evidence_missing']));
  });

  it('rejects a context that the documents scope guard rejects before reading activation', async () => {
    assertContext.mockRejectedValue(new Error('foreign context'));
    await expect(service.getReadiness({ ...context, organization_id: 99 }, '030')).rejects.toThrow('foreign context');
    expect(findEnablement).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong NIT', (row: any) => { row.dian_configuration.nit = '800987654-3'; }],
    ['wrong DV', (row: any) => { row.dian_configuration.nit_dv = '9'; }],
    ['stale certificate fingerprint', (row: any) => { row.dian_configuration.certificate_fingerprint = 'other'; }],
    ['stale software id', (row: any) => { row.dian_configuration.software_id = 'other'; }],
    ['missing evidence', (row: any) => { row.evidence = null; }],
    ['unrelated payment evidence', (row: any) => { row.evidence.evidence_type = 'payment_receipt'; }],
    ['missing verification source', (row: any) => { row.verification_source = null; }],
    ['expired certificate', (row: any) => { row.dian_configuration.certificate_expiry = new Date(Date.now() - 1000); }],
    ['KMS-only certificate without S3 credentials', (row: any) => { row.dian_configuration.certificate_s3_key = null; row.dian_configuration.certificate_password_encrypted = null; row.dian_configuration.certificate_kms_key_id = 'kms-secret'; }],
    ['missing event code', (row: any) => { row.event_codes = ['031']; }],
    ['suspended activation', (row: any) => { row.status = 'suspended'; }],
    ['testing activation', (row: any) => { row.status = 'testing'; }],
  ])('blocks readiness for %s', async (_label, mutate) => {
    const row = validRow(); mutate(row); findEnablement.mockResolvedValue(row);
    const result = await service.getReadiness(context, '030');
    expect(result.ready).toBe(false);
    expect(result.blockers.length).toBeGreaterThan(0);
    if (_label === 'testing activation') expect(result.status).toBe('testing');
    if (_label === 'KMS-only certificate without S3 credentials') expect(result.blockers).toEqual(expect.arrayContaining(['certificate_missing', 'credentials_missing']));
    if (_label === 'unrelated payment evidence') expect(result.blockers).toContain('evidence_type_invalid');
    if (_label === 'missing verification source') expect(result.blockers).toContain('verification_source_invalid');
    expect(JSON.stringify(result)).not.toMatch(/secret-cert-key|secret-password|software-id|fingerprint\":/i);
  });

  // C7c (Parte C): historia — como dueño con RADIAN, quiero que el NIT salga de mi
  // Identidad fiscal para que una copia vacía en la entidad contable no bloquee la habilitación.
  it('C7c: una copia accounting_entities.tax_id vacía ya no bloquea: el NIT sale de la identidad', async () => {
    findEntity.mockResolvedValue({ fiscal_scope: 'STORE', store_id: 11, tax_id: '' });
    const result = await service.getReadiness(context, '030');
    expect(result.blockers).not.toContain('nit_mismatch');
    expect(result.ready).toBe(true);
  });

  it('C7c: la identidad tiene un NIT distinto al de la configuración → nit_mismatch', async () => {
    findStore.mockResolvedValue({ tax_id: '800987654', nit_type: null, store_settings: null });
    const result = await service.getReadiness(context, '030');
    expect(result.blockers).toContain('nit_mismatch');
  });

  it('C7c: la identidad sin NIT → nit_mismatch; el par nit/tax_id del JSON respeta la precedencia nit > tax_id', async () => {
    findStore.mockResolvedValue({ tax_id: null, nit_type: null, store_settings: null });
    expect((await service.getReadiness(context, '030')).blockers).toContain('nit_mismatch');
    findStore.mockResolvedValue({ tax_id: '111111111', nit_type: null, store_settings: { settings: { fiscal_data: { nit: '900123456', tax_id: '999999999' } } } });
    expect((await service.getReadiness(context, '030')).blockers).not.toContain('nit_mismatch');
  });

  it('never performs writes', async () => {
    const result = await service.getReadiness(context, '030');
    expect(Object.keys(findEnablement.mock.calls[0][0])).toEqual(['where', 'select']);
    expect(findEntity.mock.calls[0][0]).toEqual({ where: { id: 7, organization_id: 5, is_active: true }, select: { fiscal_scope: true, store_id: true } });
    expect(result.ready).toBe(true);
  });

  describe('getStatus', () => {
    it('returns a safe not-started snapshot when absent', async () => {
      findEnablement.mockResolvedValue(null);
      await expect(service.getStatus(context)).resolves.toEqual({ status: 'not_started', version: 0, event_codes: [], dian_configuration_id: null, evidence_id: null, verified_at: null });
      expect(findEnablement).toHaveBeenCalledWith({ where: { organization_id: 5, accounting_entity_id: 7 }, select: { status: true, version: true, event_codes: true, dian_configuration_id: true, evidence_id: true, verified_at: true } });
    });
    it('asserts tenant context first and returns only the selected safe fields', async () => {
      findEnablement.mockResolvedValue({ status: 'verified', version: 4, event_codes: ['030'], dian_configuration_id: 20, evidence_id: 30, verified_at: new Date(), verification_source: 'secret', software_id_snapshot: 'secret', certificate_fingerprint_snapshot: 'secret' });
      const result = await service.getStatus(context);
      expect(assertContext).toHaveBeenCalledWith(context);
      expect(Object.keys(result).sort()).toEqual(['dian_configuration_id', 'event_codes', 'evidence_id', 'status', 'verified_at', 'version']);
      expect(JSON.stringify(result)).not.toMatch(/secret/);
    });
  });

  describe('requestVerification', () => {
    const input = { expected_version: 0, dian_configuration_id: 20, evidence_id: 30, event_codes: ['030', '031'] as ('030' | '031')[] };
    const makeTx = (existing: any = null) => {
      const created = { id: 4, organization_id: 5, accounting_entity_id: 7, version: 1, status: 'testing', event_codes: input.event_codes, dian_configuration_id: 20, evidence_id: 30 };
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
        received_buyer_event_enablements: { findFirst: jest.fn().mockResolvedValue(existing).mockResolvedValueOnce(existing).mockResolvedValueOnce({ ...created, version: 5 }), create: jest.fn().mockResolvedValue(created), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        dian_configurations: { findFirst: jest.fn().mockResolvedValue({ id: 20, configuration_type: 'invoicing', operation_mode: 'own_software' }) },
        fiscal_evidences: { findFirst: jest.fn().mockResolvedValue({ id: 30, evidence_type: 'test_set', storage_key: 'secret-key', content_hash: null }) },
        audit_logs: { create: jest.fn().mockResolvedValue({}) },
      };
      return { tx, created };
    };
    const request = (tx: any) => {
      (service as any).prisma.$transaction = jest.fn((cb: (inner: any) => unknown) => cb(tx));
      (service as any).prisma.withoutScope = jest.fn().mockReturnValue((service as any).prisma);
    };

    it('creates request under entity lock, audits safely in the same transaction, and returns only the allowlisted snapshot', async () => {
      const { tx, created } = makeTx(); request(tx);
      const result = await service.requestVerification({ ...context, actor_id: 9 }, input);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.received_buyer_event_enablements.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ organization_id: 5, accounting_entity_id: 7, status: 'testing', version: 1 }) }));
      expect(tx.audit_logs.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ user_id: 9, organization_id: 5, store_id: 11, resource: 'received_buyer_event_enablements', new_values: { organization_id: 5, accounting_entity_id: 7, status: 'testing', version: 1, dian_configuration_id: 20, evidence_id: 30, event_codes: input.event_codes } }) }));
      expect(result).toEqual({ status: 'testing', version: 1, event_codes: input.event_codes, dian_configuration_id: 20, evidence_id: 30 });
      expect(JSON.stringify([result, tx.audit_logs.create.mock.calls[0][0]])).not.toMatch(/secret-key|password|certificate|software_id/i);
      expect(created.status).toBe('testing');
    });

    it('rejects actorless requests before transaction', async () => {
      const { tx } = makeTx(); request(tx);
      await expect(service.requestVerification(context, input)).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
    it('writes first-class organization and null store for organization-scoped tenant requests', async () => {
      const { tx } = makeTx(); request(tx);
      await service.requestVerification({ ...context, store_id: null, is_organization: true, actor_id: 9 }, input);
      expect(tx.audit_logs.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ organization_id: 5, store_id: null }) }));
    });
    it('rejects invalid codes', async () => {
      const { tx } = makeTx(); request(tx);
      await expect(service.requestVerification({ ...context, actor_id: 9 }, { ...input, event_codes: ['099'] as any })).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
    it('rejects foreign configuration and evidence', async () => {
      const configFixture = makeTx(); request(configFixture.tx);
      configFixture.tx.dian_configurations.findFirst.mockResolvedValue(null);
      await expect(service.requestVerification({ ...context, actor_id: 9 }, input)).rejects.toBeInstanceOf(BadRequestException);
      expect(configFixture.tx.fiscal_evidences.findFirst).not.toHaveBeenCalled();
      const evidenceFixture = makeTx(); request(evidenceFixture.tx);
      evidenceFixture.tx.fiscal_evidences.findFirst.mockResolvedValue(null);
      await expect(service.requestVerification({ ...context, actor_id: 9 }, input)).rejects.toBeInstanceOf(BadRequestException);
    });
    it('detects version conflicts and resets verified readiness on resubmission', async () => {
      const stale = makeTx({ version: 3, id: 1 }); request(stale.tx);
      await expect(service.requestVerification({ ...context, actor_id: 9 }, input)).rejects.toBeInstanceOf(ConflictException);
      expect(stale.tx.received_buyer_event_enablements.updateMany).not.toHaveBeenCalled();
      const verified = makeTx({ id: 1, version: 4, status: 'verified', organization_id: 5, accounting_entity_id: 7, verification_source: 'test_set', verified_at: new Date(), verified_by_user_id: 9, software_id_snapshot: 'x', certificate_fingerprint_snapshot: 'y' }); request(verified.tx);
      const result = await service.requestVerification({ ...context, actor_id: 9 }, { ...input, expected_version: 4 });
      expect(verified.tx.received_buyer_event_enablements.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'testing', verification_source: null, verified_at: null, verified_by_user_id: null, software_id_snapshot: null, certificate_fingerprint_snapshot: null, version: { increment: 1 } }) }));
      expect(verified.tx.received_buyer_event_enablements.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1, organization_id: 5, accounting_entity_id: 7, version: 4 }, data: expect.objectContaining({ status: 'testing', version: { increment: 1 } }) }));
      expect(result.version).toBe(5);
      expect(verified.tx.audit_logs.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: 'UPDATE', old_values: expect.objectContaining({ status: 'verified', version: 4 }) }) }));
    });
    it('fails closed when audit insertion fails (transaction callback rejects)', async () => {
      const { tx } = makeTx(); tx.audit_logs.create.mockRejectedValue(new Error('db details')); request(tx);
      await expect(service.requestVerification({ ...context, actor_id: 9 }, input)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(tx.received_buyer_event_enablements.create).toHaveBeenCalled();
    });
    it('maps unique evidence/entity races to a safe conflict', async () => {
      const { tx } = makeTx(); tx.received_buyer_event_enablements.create.mockRejectedValue({ code: 'P2002' }); request(tx);
      await expect(service.requestVerification({ ...context, actor_id: 9 }, input)).rejects.toBeInstanceOf(ConflictException);
      expect(tx.audit_logs.create).not.toHaveBeenCalled();
    });
  });

  describe('verifyAsPlatformReviewer', () => {
    const verifyInput = { expected_version: 3, verification_source: 'test_set' as const, review_note: 'Revisé respuesta DIAN y set de pruebas.' };
    const makeReviewTx = () => {
      const pending = { id: 4, organization_id: 5, accounting_entity_id: 7, status: 'testing', version: 3, event_codes: ['030', '031'], dian_configuration_id: 20, evidence_id: 30, verification_source: null, verified_by_user_id: null, verified_at: null, software_id_snapshot: null, certificate_fingerprint_snapshot: null };
      const verifiedAt = new Date();
      const fresh = { ...pending, status: 'verified', version: 4, verification_source: 'test_set', verified_by_user_id: 9, verified_at: verifiedAt, software_id_snapshot: 'secret-software', certificate_fingerprint_snapshot: 'secret-fingerprint' };
      const tx: any = {
        $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
        accounting_entities: { findFirst: jest.fn().mockResolvedValue({ id: 7, fiscal_scope: 'STORE', store_id: 11 }) },
        stores: { findFirst: jest.fn().mockResolvedValue({ tax_id: '900123456', nit_type: null, store_settings: null }) },
        received_buyer_event_enablements: { findFirst: jest.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(fresh), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        dian_configurations: { findFirst: jest.fn().mockResolvedValue({ id: 20, organization_id: 5, accounting_entity_id: 7, configuration_type: 'invoicing', operation_mode: 'own_software', environment: 'production', enablement_status: 'enabled', software_id: 'secret-software', certificate_fingerprint: 'secret-fingerprint', certificate_s3_key: 'secret-cert-key', certificate_password_encrypted: 'secret-password', certificate_expiry: new Date(Date.now() + 86400000), nit: '900123456-8', nit_dv: '8' }) },
        fiscal_evidences: { findFirst: jest.fn().mockResolvedValue({ id: 30, organization_id: 5, accounting_entity_id: 7, evidence_type: 'test_set', storage_key: 'secret-evidence-key', content_hash: null }) },
        audit_logs: { create: jest.fn().mockResolvedValue({}) },
      };
      return { tx, pending, fresh };
    };
    const useTx = (tx: any) => {
      (service as any).prisma.$transaction = jest.fn((cb: (inner: any) => unknown) => cb(tx));
      (service as any).prisma.withoutScope = jest.fn().mockReturnValue((service as any).prisma);
    };
    const perform = (tx: any, input = verifyInput) => {
      useTx(tx);
      return service.verifyAsPlatformReviewer(5, 7, 9, input);
    };

    it('verifies transactionally with entity lock, scoped mutation, safe audit and safe view', async () => {
      const { tx } = makeReviewTx();
      const result = await perform(tx);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.accounting_entities.findFirst).toHaveBeenCalledWith({ where: { id: 7, organization_id: 5, is_active: true }, select: { id: true, fiscal_scope: true, store_id: true } });
      expect(tx.dian_configurations.findFirst.mock.calls[0][0].where).toEqual({ id: 20, organization_id: 5, accounting_entity_id: 7 });
      expect(tx.fiscal_evidences.findFirst.mock.calls[0][0].where).toEqual({ id: 30, organization_id: 5, accounting_entity_id: 7 });
      expect(tx.received_buyer_event_enablements.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 4, organization_id: 5, accounting_entity_id: 7, version: 3, status: 'testing' }, data: expect.objectContaining({ status: 'verified', verification_source: 'test_set', verified_by_user_id: 9, software_id_snapshot: 'secret-software', certificate_fingerprint_snapshot: 'secret-fingerprint', version: { increment: 1 } }) }));
      expect(result).toEqual({ status: 'verified', version: 4, event_codes: ['030', '031'], dian_configuration_id: 20, evidence_id: 30, verified_at: expect.any(Date) });
      const audit = tx.audit_logs.create.mock.calls[0][0].data;
      expect(audit).toEqual(expect.objectContaining({ organization_id: 5, store_id: null }));
      expect(audit.metadata.review_note).toBe(verifyInput.review_note);
      expect(audit.new_values).toEqual(expect.objectContaining({ status: 'verified', version: 4, has_software_id_snapshot: true, has_certificate_fingerprint_snapshot: true }));
      expect(JSON.stringify([result, audit])).not.toMatch(/secret-software|secret-fingerprint|secret-cert-key|secret-password|secret-evidence-key/);
    });

    it('rejects missing/short reviewer attestation before opening the transaction', async () => {
      const { tx } = makeReviewTx(); useTx(tx);
      await expect(service.verifyAsPlatformReviewer(5, 7, 9, { ...verifyInput, review_note: 'too short' })).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });
    it.each([
      ['wrong status', { status: 'verified', version: 3 }],
      ['stale version', { status: 'testing', version: 2 }],
    ])('rejects %s', async (_label, patch) => {
      const { tx, pending } = makeReviewTx(); tx.received_buyer_event_enablements.findFirst.mockReset().mockResolvedValue({ ...pending, ...patch });
      await expect(perform(tx)).rejects.toBeInstanceOf(ConflictException);
      expect(tx.received_buyer_event_enablements.updateMany).not.toHaveBeenCalled();
    });
    it('rejects cross-tenant configuration/evidence, missing or expired certificates, and NIT mismatch', async () => {
      const invalidConfig = makeReviewTx(); invalidConfig.tx.dian_configurations.findFirst.mockResolvedValue(null);
      await expect(perform(invalidConfig.tx)).rejects.toBeInstanceOf(ConflictException);
      const invalidEvidence = makeReviewTx(); invalidEvidence.tx.fiscal_evidences.findFirst.mockResolvedValue(null);
      await expect(perform(invalidEvidence.tx)).rejects.toBeInstanceOf(ConflictException);
      const missingCert = makeReviewTx(); missingCert.tx.dian_configurations.findFirst.mockResolvedValue({ ...await missingCert.tx.dian_configurations.findFirst(), certificate_s3_key: null });
      await expect(perform(missingCert.tx)).rejects.toBeInstanceOf(ConflictException);
      const expired = makeReviewTx(); expired.tx.dian_configurations.findFirst.mockResolvedValue({ ...await expired.tx.dian_configurations.findFirst(), certificate_expiry: new Date(Date.now() - 1) });
      await expect(perform(expired.tx)).rejects.toBeInstanceOf(ConflictException);
      const wrongNit = makeReviewTx(); wrongNit.tx.dian_configurations.findFirst.mockResolvedValue({ ...await wrongNit.tx.dian_configurations.findFirst(), nit: '800987654-3' });
      await expect(perform(wrongNit.tx)).rejects.toBeInstanceOf(ConflictException);
    });
    it('fails closed on audit failure and gates readiness from the verified row actually returned by the transaction', async () => {
      const failure = makeReviewTx(); failure.tx.audit_logs.create.mockRejectedValue(new Error('sensitive db error'));
      await expect(perform(failure.tx)).rejects.toBeInstanceOf(ServiceUnavailableException);
      const success = makeReviewTx();
      await perform(success.tx);
      const readRow = {
        ...success.fresh,
        dian_configuration: { organization_id: 5, accounting_entity_id: 7, configuration_type: 'invoicing', operation_mode: 'own_software', environment: 'production', enablement_status: 'enabled', software_id: success.fresh.software_id_snapshot, certificate_fingerprint: success.fresh.certificate_fingerprint_snapshot, certificate_s3_key: 'secret-cert-key', certificate_password_encrypted: 'secret-password', certificate_kms_key_id: null, certificate_expiry: new Date(Date.now() + 86400000), nit: '900123456-8', nit_dv: '8' },
        evidence: { organization_id: 5, accounting_entity_id: 7, evidence_type: 'test_set', storage_key: 'secret-evidence-key', content_hash: null },
      };
      const readEnablement = jest.fn().mockResolvedValue(readRow);
      (service as any).prisma.withoutScope.mockReturnValue({ received_buyer_event_enablements: { findFirst: readEnablement }, accounting_entities: { findFirst: jest.fn().mockResolvedValue({ fiscal_scope: 'STORE', store_id: 11 }) }, stores: { findFirst: jest.fn().mockResolvedValue({ tax_id: '900123456', nit_type: null, store_settings: null }) } });
      expect((await service.getReadiness(context, '030')).ready).toBe(true);
      const unapproved = await service.getReadiness(context, '032');
      expect(unapproved.ready).toBe(false);
      expect(unapproved.blockers).toContain('event_code_not_approved');
      expect(readEnablement).toHaveBeenCalledTimes(2);
    });
    it('rejects invalid organization, entity, reviewer IDs and versions', async () => {
      const { tx } = makeReviewTx(); useTx(tx);
      await expect(service.verifyAsPlatformReviewer(0, 7, 9, verifyInput)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.verifyAsPlatformReviewer(5, 0, 9, verifyInput)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.verifyAsPlatformReviewer(5, 7, -1, verifyInput)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.verifyAsPlatformReviewer(5, 7, 9, { ...verifyInput, expected_version: 0 })).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it.each(['testing', 'verified'])('suspends a %s activation with scoped optimistic mutation and audit', async (currentStatus) => {
      const { tx, pending } = makeReviewTx();
      const before = { ...pending, status: currentStatus, version: 6, software_id_snapshot: currentStatus === 'verified' ? 'secret-software' : null, certificate_fingerprint_snapshot: currentStatus === 'verified' ? 'secret-fingerprint' : null, verification_source: currentStatus === 'verified' ? 'test_set' : null, verified_by_user_id: currentStatus === 'verified' ? 9 : null, verified_at: currentStatus === 'verified' ? new Date() : null };
      const after = { ...before, status: 'suspended', version: 7 };
      tx.received_buyer_event_enablements.findFirst.mockReset().mockResolvedValueOnce(before).mockResolvedValueOnce(after);
      const input = { expected_version: 6, reason: 'La evidencia requiere una nueva revisión.' };
      useTx(tx);
      const result = await service.suspendAsPlatformReviewer(5, 7, 9, input);
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(tx.received_buyer_event_enablements.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 4, organization_id: 5, accounting_entity_id: 7, version: 6, status: currentStatus }, data: { status: 'suspended', version: { increment: 1 } } }));
      expect(result).toEqual({ status: 'suspended', version: 7, event_codes: ['030', '031'] });
      expect(tx.audit_logs.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ organization_id: 5, store_id: null, old_values: expect.objectContaining({ status: currentStatus }), new_values: expect.objectContaining({ status: 'suspended', version: 7 }), metadata: expect.objectContaining({ reason: input.reason }) }) }));
      expect(JSON.stringify([result, tx.audit_logs.create.mock.calls[0][0]])).not.toMatch(/secret-software|secret-fingerprint/);
      // The readiness read consumes the exact post-mutation row (with only the related records needed by its query).
      const statusReadRow = { ...after, verification_source: before.verification_source, verified_by_user_id: before.verified_by_user_id, verified_at: before.verified_at, software_id_snapshot: before.software_id_snapshot, certificate_fingerprint_snapshot: before.certificate_fingerprint_snapshot,
        dian_configuration: { organization_id: 5, accounting_entity_id: 7, configuration_type: 'invoicing', operation_mode: 'own_software', environment: 'production', enablement_status: 'enabled', software_id: 'secret-software', certificate_fingerprint: 'secret-fingerprint', certificate_s3_key: 'cert', certificate_password_encrypted: 'encrypted', certificate_kms_key_id: null, certificate_expiry: new Date(Date.now() + 86400000), nit: '900123456-8', nit_dv: '8' },
        evidence: { organization_id: 5, accounting_entity_id: 7, evidence_type: 'test_set', storage_key: 'evidence', content_hash: null } };
      (service as any).prisma.withoutScope.mockReturnValue({ received_buyer_event_enablements: { findFirst: jest.fn().mockResolvedValue(statusReadRow) }, accounting_entities: { findFirst: jest.fn().mockResolvedValue({ fiscal_scope: 'STORE', store_id: 11 }) }, stores: { findFirst: jest.fn().mockResolvedValue({ tax_id: '900123456', nit_type: null, store_settings: null }) } });
      const readiness = await service.getReadiness(context, '030');
      expect(readiness.ready).toBe(false);
      expect(readiness.status).toBe('suspended');
      expect(readiness.blockers).toContain('suspended');
    });

    it('rejects invalid reviewer/version/reason and version/status races; audit failure aborts', async () => {
      const validInput = { expected_version: 3, reason: 'La evidencia requiere una nueva revisión.' };
      const invalid = makeReviewTx(); useTx(invalid.tx);
      await expect(service.suspendAsPlatformReviewer(0, 7, 9, validInput)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.suspendAsPlatformReviewer(5, 7, 0, validInput)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.suspendAsPlatformReviewer(5, 7, 9, { ...validInput, expected_version: 0 })).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.suspendAsPlatformReviewer(5, 7, 9, { ...validInput, reason: 'short' })).rejects.toBeInstanceOf(BadRequestException);
      expect(invalid.tx.$queryRaw).not.toHaveBeenCalled();

      const race = makeReviewTx(); race.tx.received_buyer_event_enablements.findFirst.mockReset().mockResolvedValue({ id: 4, status: 'testing', version: 3, event_codes: ['030'], dian_configuration_id: 20, evidence_id: 30, organization_id: 99, accounting_entity_id: 7 });
      useTx(race.tx);
      await expect(service.suspendAsPlatformReviewer(5, 7, 9, validInput)).rejects.toBeInstanceOf(ConflictException);
      expect(race.tx.received_buyer_event_enablements.updateMany).not.toHaveBeenCalled();

      const concurrent = makeReviewTx();
      concurrent.tx.received_buyer_event_enablements.findFirst.mockReset().mockResolvedValue({ id: 4, organization_id: 5, accounting_entity_id: 7, status: 'testing', version: 3, event_codes: ['030'], dian_configuration_id: 20, evidence_id: 30 });
      concurrent.tx.received_buyer_event_enablements.updateMany.mockResolvedValue({ count: 0 });
      useTx(concurrent.tx);
      await expect(service.suspendAsPlatformReviewer(5, 7, 9, validInput)).rejects.toBeInstanceOf(ConflictException);
      expect(concurrent.tx.audit_logs.create).not.toHaveBeenCalled();

      const auditFailure = makeReviewTx(); auditFailure.tx.audit_logs.create.mockRejectedValue(new Error('sensitive detail')); useTx(auditFailure.tx);
      await expect(service.suspendAsPlatformReviewer(5, 7, 9, validInput)).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });
});
