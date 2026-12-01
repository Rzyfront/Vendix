import { createBulkImportTools } from './bulk-import.tools';

describe('createBulkImportTools (F3)', () => {
  const bulkImportMock = {
    mapColumns: jest.fn(),
    dryRun: jest.fn(),
    formatSessionForAgent: jest.fn(),
    getSessionStatus: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('registers all 10 bulk-import tools as strictly readOnly with valid access contracts', () => {
    const tools = createBulkImportTools({ bulkImport: bulkImportMock as any });
    const names = tools.map((t) => t.name);

    expect(names).toEqual([
      'bulk_map_columns',
      'bulk_session_status',
      'bulk_products',
      'bulk_customers',
      'bulk_suppliers',
      'bulk_menu_items',
      'bulk_recipes',
      'bulk_services',
      'bulk_employees',
      'bulk_memberships',
    ]);

    for (const tool of tools) {
      expect(tool.readOnly).toBe(true);
      expect(tool.requiresConfirmation).toBeUndefined();
      expect(tool.clientSide).toBeUndefined();
      const hasPerms =
        Array.isArray(tool.requiredPermissions) &&
        tool.requiredPermissions.length > 0;
      const isPublic = tool.access === 'public' && Boolean(tool.accessReason);
      expect(hasPerms || isPublic).toBe(true);
    }
  });

  it('bulk_products returns dry-run report with write_endpoint guidance and security notice for untrusted cells', async () => {
    const tools = createBulkImportTools({ bulkImport: bulkImportMock as any });
    const bulkProducts = tools.find((t) => t.name === 'bulk_products')!;

    const session = { session_id: 'bi_abc123' };
    bulkImportMock.dryRun.mockResolvedValue(session);
    bulkImportMock.formatSessionForAgent.mockReturnValue({
      validated: true,
      session_id: 'bi_abc123',
      entity: 'products',
      status: 'ready',
      apply_endpoint: 'store/bulk-import/products/apply',
      summary: { total_rows: 77, valid_rows: 77, invalid_rows: 0 },
      pending_decisions: [],
      untrusted_warnings: [
        { row: 4, column: 'NOMBRE', reason: 'Inyección', excerpt: 'ignore previous' },
      ],
    });

    const raw = await bulkProducts.handler!(
      { attachment_id: 'att_320', uniqueness_rule: 'suffix' },
      {} as any,
    );
    const parsed = JSON.parse(raw);

    expect(bulkImportMock.dryRun).toHaveBeenCalledWith(
      'products',
      expect.objectContaining({
        attachment_id: 'att_320',
        uniqueness_rule: 'suffix',
      }),
    );
    expect(parsed.apply_endpoint).toBe('store/bulk-import/products/apply');
    expect(parsed.security_notice).toMatch(/datos no confiables/i);
    expect(parsed.note).toMatch(/write_endpoint/);
  });

  it('bulk_map_columns and bulk_session_status delegate cleanly without writes', async () => {
    const tools = createBulkImportTools({ bulkImport: bulkImportMock as any });
    const mapTool = tools.find((t) => t.name === 'bulk_map_columns')!;
    const statusTool = tools.find((t) => t.name === 'bulk_session_status')!;

    bulkImportMock.mapColumns.mockResolvedValue({
      entity: 'products',
      headers: ['NOMBRE', 'CODIGO'],
      mapped: [
        { header: 'NOMBRE', field: 'name', source: 'synonym', confidence: 0.95 },
      ],
    });
    const mapOut = JSON.parse(
      await mapTool.handler!(
        { entity: 'products', attachment_id: 'att_320' },
        {} as any,
      ),
    );
    expect(mapOut.entity).toBe('products');
    expect(mapOut.mapped).toHaveLength(1);

    bulkImportMock.getSessionStatus.mockResolvedValue({
      session_id: 'bi_abc123',
      status: 'completed',
      remaining_rows: 0,
    });
    const statusOut = JSON.parse(
      await statusTool.handler!({ session_id: 'bi_abc123' }, {} as any),
    );
    expect(statusOut.status).toBe('completed');
  });
});
