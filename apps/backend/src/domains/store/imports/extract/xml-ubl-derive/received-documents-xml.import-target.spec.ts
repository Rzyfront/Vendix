import { RequestContextService } from '@common/context/request-context.service';
import {
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportStagingRow,
} from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { UBL_HEADERS } from '../tabular/xml.extractor';
import { ReceivedDocumentsXmlImportTarget } from './received-documents-xml.import-target';
import { RECEIVED_XML_CLAIM_MS, RECEIVED_XML_PERMISSION, receivedXmlView } from './received-xml-delivery';
import { ReceivedXmlImportTargetsRegistrar } from './received-xml-import-targets.registrar';

/**
 * u3-18 · el destino que solo deriva (S12, S19 · R7, D11): la fila de un XML
 * UBL nunca suma a «Cargar» y el importador no escribe ni deshace nada.
 */
const row = (id: number, cufe: string | null, extra: Partial<ImportStagingRow> = {}) =>
  ({ id, table_id: '1', row_ref: `r${id}`, row_number: id, data: { cufe }, action: 'create', status: 'valid', issues: [], ...extra }) as ImportStagingRow;

const build = (registered: string[] = []) => {
  const db = { $queryRaw: jest.fn(async () => registered.map((cufe) => ({ cufe }))) };
  return { db, target: new ReceivedDocumentsXmlImportTarget({ withoutScope: () => db } as never) };
};
const asStore = <T>(fn: () => Promise<T>) => RequestContextService.runIsolated({ store_id: 11, organization_id: 5 } as never, fn);

describe('ReceivedDocumentsXmlImportTarget', () => {
  it('permiso de hoy (`invoicing:received:import`) y sin deshacer; el registrar lo registra', () => {
    const { target } = build();
    expect(target.requiredPermission).toBe(IMPORT_TARGET_PERMISSIONS.received_documents_xml.load);
    expect(RECEIVED_XML_PERMISSION).toBe('invoicing:received:import');
    expect(target.revertPermission).toBeNull();
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.fields.map((f) => f.key)).toEqual([...UBL_HEADERS]);
    const registry = new ImportTargetRegistry();
    new ReceivedXmlImportTargetsRegistrar(registry, {} as never).onModuleInit();
    expect(registry.get('received_documents_xml')).toBeInstanceOf(ReceivedDocumentsXmlImportTarget);
  });

  it('la fila es `skip`; con un CUFE que la tienda ya tiene dice «Ya estaba en Vendix»', async () => {
    const { target } = build(['abc']);
    const out = await asStore(() => target.validateRows([row(1, 'ABC'), row(2, 'nuevo'), row(3, null), row(4, 'x', { status: 'excluded' })], { table_id: '1' }));
    expect(out.map((v) => [v.row_id, v.action, v.status, v.issues[0]?.message])).toEqual([
      [1, 'skip', 'warning', 'Ya estaba en Vendix'],
      [2, 'skip', 'valid', undefined],
      [3, 'skip', 'valid', undefined],
    ]);
    await expect(target.validateRows([row(1, 'a')], { table_id: '1' })).rejects.toThrow(/store/);
  });

  it('en una carga mixta la omite sin tocar la base, y no hay nada que deshacer', async () => {
    const tx = new Proxy({}, { get: () => { throw new Error('must not write'); } });
    const { target } = build();
    await expect(target.applyPage([row(1, 'a')], { tx } as never)).resolves.toEqual([{ row_id: 1n, status: 'skipped' }]);
    await expect(target.revert([{ id: 5 } as never], [], { tx } as never)).resolves.toEqual([{ item_id: 5, status: 'not_applicable' }]);
  });
});

describe('receivedXmlView · qué botón ve la persona', () => {
  const NOW = Date.parse('2026-12-24T12:00:00Z');
  const at = (ms: number) => new Date(NOW - ms).toISOString();
  const viewer = { is_author: true, permissions: [RECEIVED_XML_PERMISSION] };
  const view = (delivery: object | null, run = { status: 'ready' }, who: Parameters<typeof receivedXmlView>[2] = viewer) =>
    receivedXmlView({ target_key: 'received_documents_xml', decided_by: delivery && { received_document: delivery } }, run, who, NOW).received_document;

  it('«Registrar…» al llegar, «Reintentar» tras un error o un intento caído, nada mientras registra o cuando ya quedó', () => {
    expect(view(null)).toEqual({ status: 'pending', action: 'register' });
    expect(view({ status: 'failed', at: at(1), message: 'El NIT no corresponde' })).toEqual({ status: 'failed', message: 'El NIT no corresponde', action: 'retry' });
    expect(view({ status: 'registering', at: at(1000) })).toEqual({ status: 'registering', action: null });
    expect(view({ status: 'registering', at: at(RECEIVED_XML_CLAIM_MS) })).toEqual({ status: 'registering', action: 'retry' });
    expect(view({ status: 'registered', at: at(1), document_id: 90 })).toEqual({ status: 'registered', document_id: 90, action: null });
  });

  it('el botón es solo del autor con el permiso (o superadmin), en revisión o tras cargar el resto', () => {
    expect(view(null, { status: 'ready' }, { ...viewer, is_author: false })?.action).toBeNull();
    expect(view(null, { status: 'ready' }, { ...viewer, permissions: [] })?.action).toBeNull();
    expect(view(null, { status: 'ready' }, { is_author: true, permissions: [], is_super_admin: true })?.action).toBe('register');
    expect(view(null, { status: 'completed' })?.action).toBe('register');
    for (const status of ['analyzing', 'applying', 'cancelled', 'expired']) expect(view(null, { status })?.action).toBeNull();
  });

  it('otra tabla no trae nada', () => {
    expect(receivedXmlView({ target_key: 'products', decided_by: null }, { status: 'ready' }, viewer)).toEqual({});
  });
});
