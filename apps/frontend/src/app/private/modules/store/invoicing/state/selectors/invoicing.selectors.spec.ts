import { selectSupportDocumentDianConfigStatus } from './invoicing.selectors';
import { DianConfig } from '../../interfaces/invoice.interface';

describe('selectSupportDocumentDianConfigStatus', () => {
  const config = (overrides: Partial<DianConfig>): DianConfig =>
    ({
      id: 1,
      is_default: true,
      enablement_status: 'enabled',
      certificate_expiry: null,
      configuration_type: 'invoicing',
      ...overrides,
    }) as DianConfig;

  const project = (configs: DianConfig[]) =>
    selectSupportDocumentDianConfigStatus.projector(configs);

  it('ignores an enabled sales-invoicing config: the support document is not enabled by it', () => {
    const status = project([config({ id: 1, configuration_type: 'invoicing' })]);
    expect(status.configured).toBeFalse();
    expect(status.reason).toBe('missing');
  });

  it('reports not_enabled when the support_document config has not passed its test set', () => {
    const status = project([
      config({ id: 1, configuration_type: 'invoicing' }),
      config({
        id: 2,
        configuration_type: 'support_document',
        enablement_status: 'not_started',
      }),
    ]);
    expect(status.configured).toBeFalse();
    expect(status.reason).toBe('not_enabled');
    expect(status.default?.id).toBe(2);
  });

  it('is configured with an enabled support_document config even without a sales default', () => {
    const status = project([
      config({ id: 1, configuration_type: 'invoicing', is_default: false, enablement_status: 'not_started' }),
      config({ id: 2, configuration_type: 'support_document', is_default: true }),
    ]);
    expect(status.configured).toBeTrue();
    expect(status.default?.id).toBe(2);
  });
});
