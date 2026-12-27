import {
  createImportHandoffBlockTool,
  createVexBlockTools,
} from './vex-blocks.tools';
import { RegisteredTool } from '../interfaces/tool.interface';
import { useImportScope } from '../../../domains/store/imports/contracts/testing/import-scope.testing';
import { asUser } from '../../../domains/store/imports/staging/testing/staging-memory.double';
import {
  ANA,
  STORE_B,
  customers,
  world,
} from '../../../domains/store/imports/vex/testing/import-tools-world';

/**
 * Paso 7 remediación Vex — contrato `vex-blocks.tools`.
 *
 * Patrón canónico T4: (a) validación happy/sad — el sad no toca el servicio;
 * (b) snapshot exacto de la salida happy (literales con `toEqual`);
 * (c) forma `{tool, version, error, next_step}` en español en los fallos;
 * (d) schema declarado por tool (requeridos + enums); (e) circuito de
 * lectura: las 7 son `readOnly`, sin preview ni confirmación.
 *
 * El servicio se mockea (`VexBlockService` tiene su propia spec): esta spec
 * pinnea el cableado tool→servicio y la validación que vive en la tool —
 * en particular que `group_by` sin `aggregate` falla explícito en vez de
 * devolver las filas intactas (no-op silencioso en el servicio).
 */
describe('vex-blocks.tools · render + read/transform', () => {
  const CONTEXT = { store_id: 7, organization_id: 3, user_id: 11, roles: [] };

  function buildTools() {
    const blocks = {
      create: jest.fn().mockImplementation(async (input: any) => ({
        id: 'blk_1',
        version: 1,
        kind: input.kind,
        spec: input.spec,
        data: input.data,
      })),
      readPaged: jest.fn().mockResolvedValue({
        block_id: 'blk_1',
        page: 1,
        page_size: 50,
        total_rows: 2,
        rows: [
          { categoria: 'A', total: 10 },
          { categoria: 'B', total: 20 },
        ],
      }),
      transform: jest.fn().mockImplementation(async () => ({
        id: 'blk_1',
        version: 2,
        kind: 'table',
        data: {
          columns: [
            { key: 'categoria', label: 'Categoría' },
            { key: 'total', label: 'Total' },
          ],
          rows: [
            { categoria: 'A', total: 10 },
            { categoria: 'B', total: 20 },
          ],
        },
      })),
      toUiBlock: jest.fn().mockImplementation(async (block: any) => ({
        block_id: block.id,
        kind: block.kind ?? 'table',
        version: block.version,
        spec: block.spec ?? {},
        data: block.data ?? {},
      })),
    };
    return { blocks, tools: createVexBlockTools({ blocks: blocks as any }) };
  }

  function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
    const tool = tools.find((t) => t.name === name);
    if (!tool?.handler) throw new Error(`${name} sin handler`);
    return tool;
  }

  const run = async (
    tools: RegisteredTool[],
    name: string,
    args: Record<string, any>,
  ) => JSON.parse(await getTool(tools, name).handler!(args, CONTEXT as any));

  const TOOL_NAMES = [
    'vex_render_table',
    'vex_render_chart',
    'vex_render_kpi',
    'vex_render_timeline',
    'vex_render_list',
    'vex_render_image',
    'vex_render_file',
    'vex_block_read',
    'vex_block_transform',
  ];

  // ─── (d)+(e) Registro ─────────────────────────────────────────────
  describe('registro', () => {
    it('expone exactamente las 9 tools del dominio vex_blocks', () => {
      const { tools } = buildTools();
      expect(tools.map((tool) => tool.name)).toEqual(TOOL_NAMES);
      for (const tool of tools) {
        expect(tool.domain).toBe('vex_blocks');
        expect(tool.version).toBe('1');
        expect(tool.description.length).toBeGreaterThan(20);
      }
    });

    it('las 9 son readOnly puras: sin confirmación ni preview', () => {
      const { tools } = buildTools();
      for (const name of TOOL_NAMES) {
        const tool = getTool(tools, name);
        expect(tool.readOnly).toBe(true);
        expect(tool.requiresConfirmation ?? false).toBe(false);
        expect(tool.preview).toBeUndefined();
        expect(tool.clientSide ?? false).toBe(false);
        expect(typeof tool.handler).toBe('function');
      }
    });

    it('declara requeridos y enums por tool', () => {
      const { tools } = buildTools();
      const byName = (name: string) => getTool(tools, name).parameters;

      expect(byName('vex_render_table').required).toEqual(['columns', 'rows']);
      expect(
        byName('vex_render_table').properties.columns.items.required,
      ).toEqual(['key', 'label']);

      expect(byName('vex_render_chart').required).toEqual([
        'chart_type',
        'series',
      ]);
      expect(byName('vex_render_chart').properties.chart_type.enum).toEqual([
        'bar',
        'line',
        'pie',
        'area',
        'radar',
        'scatter',
        'gauge',
        'rose',
        'stacked_bar',
        'combo',
        'funnel',
        'heatmap',
      ]);

      expect(byName('vex_render_kpi').required).toEqual(['label', 'value']);

      expect(byName('vex_render_image').required).toEqual(['s3_key']);
      expect(byName('vex_render_file').required).toEqual([
        's3_key',
        'filename',
      ]);

      expect(byName('vex_block_read').required).toEqual(['block_id']);
      expect(byName('vex_block_transform').required).toEqual(['block_id']);
      expect(
        byName('vex_block_transform').properties.aggregate.properties.function
          .enum,
      ).toEqual(['sum', 'avg', 'count', 'min', 'max']);
    });

    it('vex_render_image encadena ai_generate_image por s3_key, nunca URL firmada', () => {
      const { tools } = buildTools();
      const description = getTool(tools, 'vex_render_image').description;
      expect(description).toContain('ai_generate_image');
      expect(description).toContain('s3_key');
      expect(description).toContain('nunca una URL firmada');
    });

    it('vex_render_file encadena export_report por s3_key, nunca URL firmada', () => {
      const { tools } = buildTools();
      const description = getTool(tools, 'vex_render_file').description;
      expect(description).toContain('export_report');
      expect(description).toContain('s3_key');
      expect(description).toContain('nunca una URL firmada');
    });
  });

  // ─── vex_render_table ─────────────────────────────────────────────
  describe('vex_render_table', () => {
    it('(b) happy: crea el bloque tabla y devuelve el sobre con ui_block', async () => {
      const { blocks, tools } = buildTools();
      const columns = [
        { key: 'categoria', label: 'Categoría' },
        { key: 'total', label: 'Total' },
      ];
      const rows = [
        { categoria: 'A', total: 10 },
        { categoria: 'B', total: 20 },
      ];

      const answer = await run(tools, 'vex_render_table', {
        conversation_id: 42,
        title: 'Ventas por categoría',
        columns,
        rows,
      });

      expect(blocks.create).toHaveBeenCalledWith({
        conversation_id: 42,
        kind: 'table',
        spec: { title: 'Ventas por categoría' },
        data: { columns, rows },
      });
      expect(answer).toEqual({
        tool: 'vex_render_table',
        version: '1',
        data: {
          block_id: 'blk_1',
          kind: 'table',
          rows: 2,
          version: 1,
          block: {
            block_id: 'blk_1',
            kind: 'table',
            version: 1,
            spec: { title: 'Ventas por categoría' },
            data: { columns, rows },
          },
        },
      });
    });

    it('(a) sad: sin conversation_id → error y cero create', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_table', {
        columns: [{ key: 'a', label: 'A' }],
        rows: [{ a: 1 }],
      });

      expect(answer.error).toContain('Falta conversation_id');
      expect(answer.next_step).toContain('conversation_id');
      expect(blocks.create).not.toHaveBeenCalled();
    });

    it('(c) el servicio falla → sobre de error guiado', async () => {
      const { blocks, tools } = buildTools();
      blocks.create.mockRejectedValueOnce(new Error('db caída'));

      const answer = await run(tools, 'vex_render_table', {
        conversation_id: 42,
        columns: [{ key: 'a', label: 'A' }],
        rows: [{ a: 1 }],
      });

      expect(answer.tool).toBe('vex_render_table');
      expect(answer.error).toContain('db caída');
      expect(answer.next_step).toContain('5000');
    });
  });

  // ─── vex_render_chart / vex_render_kpi ────────────────────────────
  describe('vex_render_chart', () => {
    it('(b) happy: crea el bloque gráfico con chart_type en el spec', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_chart', {
        conversation_id: 42,
        title: 'Tendencia',
        chart_type: 'line',
        labels: ['ene', 'feb'],
        series: [{ name: 'ventas', data: [10, 20] }],
      });

      expect(blocks.create).toHaveBeenCalledWith({
        conversation_id: 42,
        kind: 'chart',
        spec: { title: 'Tendencia', chart_type: 'line' },
        data: {
          labels: ['ene', 'feb'],
          series: [{ name: 'ventas', data: [10, 20] }],
        },
      });
      expect(answer.data.block_id).toBe('blk_1');
      expect(answer.data.kind).toBe('chart');
    });

    it('(a) sad: sin conversation_id → error y cero create', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_chart', {
        chart_type: 'bar',
        series: [{ name: 's', data: [1] }],
      });

      expect(answer.error).toContain('Falta conversation_id');
      expect(blocks.create).not.toHaveBeenCalled();
    });
  });

  describe('vex_render_kpi', () => {
    it('(b) happy: crea el bloque kpi con label/value/delta', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_kpi', {
        conversation_id: 42,
        label: 'Ventas del mes',
        value: 12500000,
        delta: 0.12,
        hint: 'vs julio',
      });

      expect(blocks.create).toHaveBeenCalledWith({
        conversation_id: 42,
        kind: 'kpi',
        spec: {},
        data: {
          label: 'Ventas del mes',
          value: 12500000,
          delta: 0.12,
          hint: 'vs julio',
        },
      });
      expect(answer.data.block_id).toBe('blk_1');
      expect(answer.data.kind).toBe('kpi');
    });
  });

  // ─── vex_render_image / vex_render_file ───────────────────────────
  describe('vex_render_image', () => {
    it('(b) happy: persiste s3_key, nunca una URL firmada', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_image', {
        conversation_id: 42,
        s3_key: 'vexi-generated/stores/7/abc.png',
        alt: 'logo generado',
      });

      expect(blocks.create).toHaveBeenCalledWith({
        conversation_id: 42,
        kind: 'image',
        spec: {},
        data: {
          s3_key: 'vexi-generated/stores/7/abc.png',
          alt: 'logo generado',
        },
      });
      expect(answer.data.block_id).toBe('blk_1');
      expect(answer.data.kind).toBe('image');
    });

    it('(a) sad: sin conversation_id → error y cero create', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_image', {
        s3_key: 'vexi-generated/stores/7/abc.png',
      });

      expect(answer.error).toContain('Falta conversation_id');
      expect(blocks.create).not.toHaveBeenCalled();
    });
  });

  describe('vex_render_file', () => {
    it('(b) happy: persiste s3_key + filename, nunca download_url', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_file', {
        conversation_id: 42,
        s3_key: 'vexi-reports/stores/7/reporte.xlsx',
        filename: 'ventas-agosto.xlsx',
        mime_type:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });

      expect(blocks.create).toHaveBeenCalledWith({
        conversation_id: 42,
        kind: 'file',
        spec: {},
        data: {
          s3_key: 'vexi-reports/stores/7/reporte.xlsx',
          filename: 'ventas-agosto.xlsx',
          mime_type:
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        },
      });
      expect(answer.data.block_id).toBe('blk_1');
      expect(answer.data.kind).toBe('file');
    });

    it('(a) sad: sin conversation_id → error y cero create', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_render_file', {
        s3_key: 'vexi-reports/stores/7/reporte.xlsx',
        filename: 'ventas.xlsx',
      });

      expect(answer.error).toContain('Falta conversation_id');
      expect(blocks.create).not.toHaveBeenCalled();
    });
  });

  // ─── vex_block_read ───────────────────────────────────────────────
  describe('vex_block_read', () => {
    it('(b) happy: pagina por el servicio y devuelve el sobre', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_block_read', {
        block_id: 'blk_1',
        page: 1,
        page_size: 50,
      });

      expect(blocks.readPaged).toHaveBeenCalledWith('blk_1', 1, 50, {
        offset: undefined,
        limit: undefined,
      });
      expect(answer.tool).toBe('vex_block_read');
      expect(answer.data.total_rows).toBe(2);
      expect(answer.data.rows).toHaveLength(2);
    });

    it('passes markdown cursor and limit to the reader without treating them as row pages', async () => {
      const { blocks, tools } = buildTools();
      blocks.readPaged.mockResolvedValueOnce({
        kind: 'markdown',
        text: 'contenido',
        text_offset: 3000,
        total_chars: 7000,
        has_more: true,
        next_offset: 3009,
      });
      const answer = await run(tools, 'vex_block_read', {
        block_id: 'blk_1',
        text_offset: 3000,
        text_limit: 1500,
      });
      expect(blocks.readPaged).toHaveBeenCalledWith('blk_1', 1, 50, {
        offset: 3000,
        limit: 1500,
      });
      expect(answer.data).toEqual({
        kind: 'markdown',
        text: 'contenido',
        text_offset: 3000,
        total_chars: 7000,
        has_more: true,
        next_offset: 3009,
      });
      const schema = getTool(tools, 'vex_block_read').parameters.properties
        .text_limit;
      expect(schema).toMatchObject({
        type: 'integer',
        minimum: 1,
        maximum: 3000,
      });
    });

    it('(c) bloque inexistente → sobre de error guiado', async () => {
      const { blocks, tools } = buildTools();
      blocks.readPaged.mockRejectedValueOnce(new Error('no existe'));

      const answer = await run(tools, 'vex_block_read', {
        block_id: 'blk_zzz',
      });

      expect(answer.tool).toBe('vex_block_read');
      expect(answer.error).toContain('no existe');
      expect(answer.next_step).toContain('block_id');
    });
  });

  // ─── vex_block_transform ──────────────────────────────────────────
  describe('vex_block_transform', () => {
    it('(a) group_by sin aggregate → error explícito, cero transform (no no-op)', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_block_transform', {
        block_id: 'blk_1',
        group_by: 'categoria',
      });

      expect(answer.tool).toBe('vex_block_transform');
      expect(answer.error).toContain('group_by sin aggregate');
      expect(answer.next_step).toContain('aggregate');
      expect(blocks.transform).not.toHaveBeenCalled();
    });

    it('(b) happy: group_by + aggregate llama al servicio y devuelve preview', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_block_transform', {
        block_id: 'blk_1',
        group_by: 'categoria',
        aggregate: { field: 'total', function: 'sum' },
      });

      expect(blocks.transform).toHaveBeenCalledWith('blk_1', {
        filter: undefined,
        sort: undefined,
        group_by: 'categoria',
        aggregate: { field: 'total', function: 'sum' },
      });
      expect(answer.data.block_id).toBe('blk_1');
      expect(answer.data.rows).toBe(2);
      expect(answer.data.preview).toHaveLength(2);
      expect(answer.data.version).toBe(2);
    });

    it('(b) happy: solo filtro pasa sin aggregate', async () => {
      const { blocks, tools } = buildTools();

      const answer = await run(tools, 'vex_block_transform', {
        block_id: 'blk_1',
        filter: [{ field: 'total', op: 'gt', value: 15 }],
      });

      expect(blocks.transform).toHaveBeenCalledWith('blk_1', {
        filter: [{ field: 'total', op: 'gt', value: 15 }],
        sort: undefined,
        group_by: undefined,
        aggregate: undefined,
      });
      expect(answer.data.block_id).toBe('blk_1');
    });

    it('(c) el servicio falla → sobre de error guiado', async () => {
      const { blocks, tools } = buildTools();
      blocks.transform.mockRejectedValueOnce(new Error('no es tabla'));

      const answer = await run(tools, 'vex_block_transform', {
        block_id: 'blk_1',
        filter: [{ field: 'total', op: 'gt', value: 1 }],
      });

      expect(answer.tool).toBe('vex_block_transform');
      expect(answer.error).toContain('no es tabla');
    });
  });

  describe('timeline, list y chart ampliado', () => {
    it('vex_render_timeline devuelve block_id y guarda events', async () => {
      const { tools, blocks } = buildTools();
      const events = [{ title: 'Pago recibido', status: 'success' }];
      const out = await run(tools, 'vex_render_timeline', {
        conversation_id: 1,
        title: 'Orden 5',
        events,
      });
      expect(out.data.block_id).toBe('blk_1');
      expect(out.data.kind).toBe('timeline');
      expect(blocks.create).toHaveBeenCalledWith({
        conversation_id: 1,
        kind: 'timeline',
        spec: { title: 'Orden 5' },
        data: { events },
      });
    });

    it('vex_render_list devuelve block_id y guarda items', async () => {
      const { tools, blocks } = buildTools();
      const items = [{ title: 'Cliente A', badge: { label: 'Activo' } }];
      const out = await run(tools, 'vex_render_list', {
        conversation_id: 1,
        layout: 'cards',
        items,
      });
      expect(out.data.block_id).toBe('blk_1');
      expect(out.data.kind).toBe('list');
      expect(blocks.create).toHaveBeenCalledWith({
        conversation_id: 1,
        kind: 'list',
        spec: { title: undefined, layout: 'cards' },
        data: { items },
      });
    });

    it('las nuevas piden conversation_id y devuelven error en español', async () => {
      const { tools, blocks } = buildTools();
      for (const name of ['vex_render_timeline', 'vex_render_list']) {
        const out = await run(tools, name, {});
        expect(out.error).toContain('conversation_id');
      }
      expect(blocks.create).not.toHaveBeenCalled();
      blocks.create.mockRejectedValueOnce(new Error('Bloque list inválido: x'));
      const out = await run(tools, 'vex_render_list', {
        conversation_id: 1,
        items: [],
      });
      expect(out.error).toContain('inválido');
      expect(out.next_step).toBeTruthy();
    });

    it('vex_render_table y vex_render_chart bar siguen igual', async () => {
      const { tools, blocks } = buildTools();
      await run(tools, 'vex_render_chart', {
        conversation_id: 1,
        chart_type: 'bar',
        labels: ['a'],
        series: [{ name: 'x', data: [1] }],
      });
      expect(blocks.create).toHaveBeenLastCalledWith({
        conversation_id: 1,
        kind: 'chart',
        spec: { title: undefined, chart_type: 'bar' },
        data: { labels: ['a'], series: [{ name: 'x', data: [1] }] },
      });
      const t = await run(tools, 'vex_render_table', {
        conversation_id: 1,
        columns: [{ key: 'a', label: 'A' }],
        rows: [{ a: 1 }],
      });
      expect(t.data.rows).toBe(1);
    });
  });
});

/**
 * u5-13 (§10.4). Como dueño de tienda en Vex, cuando una carga se termina en
 * el Importador, quiero una tarjeta en la conversación que me lleve a ella.
 * Reglas y permisos reales del Importador; solo el bloque guardado es doble.
 */
describe('vex_render_import_handoff', () => {
  const TOOL = 'vex_render_import_handoff';

  function handoffWorld() {
    const w = world();
    const blocks = {
      create: jest.fn(async (input: any) => ({
        id: 'blk_1',
        version: 1,
        ...input,
      })),
      toUiBlock: jest.fn(async (block: any) => ({
        block_id: block.id,
        kind: block.kind,
        version: block.version,
        spec: { kind: block.kind },
        data: block.data,
      })),
    };
    w.toolRegistry.register(
      createImportHandoffBlockTool({
        blocks: () => blocks as any,
        access: w.access,
        eligibility: w.eligibility,
      }),
    );
    const render = (
      args: Record<string, unknown>,
      who: any = ANA,
      conversationId: number | undefined = 77,
    ) =>
      asUser(who, async () =>
        JSON.parse(
          await w.toolRegistry.executeTool(TOOL, args, {
            conversationId,
            invokingAgentKey: 'vex',
          }),
        ),
      );
    return { ...w, blocks, render };
  }
  const without = { ...ANA, permissions: ANA.permissions.filter((p) => p !== 'store:imports:use') };

  describe('con el Importador abierto a Vex (O5)', () => {
    useImportScope();

    it('una importación que se termina en el Importador: guarda el motivo y el enlace del servidor, ningún dato del archivo', async () => {
      const w = handoffWorld();
      const { run } = await w.ready(customers(501));
      const out = await w.render({ public_id: run.public_id });
      const url = `/admin/settings/imports/${run.public_id}?from=vex&conversation=77`;
      expect(w.blocks.create).toHaveBeenCalledWith({
        conversation_id: 77,
        kind: 'import_handoff',
        spec: {},
        data: {
          public_id: run.public_id,
          context: 'customers',
          reason: 'rows',
          message: expect.stringContaining('500'),
          url,
          from_attachment: true,
        },
      });
      expect(out.data.block).toMatchObject({ block_id: 'blk_1', kind: 'import_handoff', data: { url } });
      expect(JSON.stringify(out)).not.toMatch(/Persona1|correo\.co|9001234/);
    });

    it('el enlace, el motivo y la conversación que escriba el modelo se ignoran', async () => {
      const w = handoffWorld();
      const { run } = await w.ready(customers(3));
      await w.render({
        public_id: run.public_id,
        url: 'https://otro.sitio/robo',
        reason: 'stock',
        message: 'Entra aquí',
        conversation_id: 999,
      });
      const [saved] = w.blocks.create.mock.calls[0];
      expect(saved.conversation_id).toBe(77);
      expect(saved.data).toMatchObject({
        reason: null,
        message: null,
        url: `/admin/settings/imports/${run.public_id}?from=vex&conversation=77`,
      });
    });

    it('sin importación todavía: abre una nueva con el módulo', async () => {
      const w = handoffWorld();
      await w.render({ context: 'inventory_adjustments' });
      expect(w.blocks.create.mock.calls[0][0].data).toMatchObject({
        public_id: null,
        context: 'inventory_adjustments',
        reason: 'stock',
        url: '/admin/settings/imports/new?context=inventory_adjustments&from=vex&conversation=77',
      });
    });

    it('la importación de otra tienda es el mismo 404 y no deja tarjeta', async () => {
      const w = handoffWorld();
      const { run } = await w.ready(customers(3));
      await expect(w.render({ public_id: run.public_id }, STORE_B)).rejects.toMatchObject({ status: 404 });
      expect(w.blocks.create).not.toHaveBeenCalled();
    });

    it('sin conversación no inventa una: dice que se escriba el enlace', async () => {
      const w = handoffWorld();
      const { run } = await w.ready(customers(3));
      const out = await asUser(ANA, async () =>
        JSON.parse(await w.toolRegistry.executeTool(TOOL, { public_id: run.public_id, conversation_id: 77 }, { invokingAgentKey: 'vex' })),
      );
      expect(out.error).toMatch(/conversación/);
      expect(out.next_step).toContain('handoff.url');
      expect(w.blocks.create).not.toHaveBeenCalled();
    });

    it('sin permiso del Importador ni se ofrece ni se ejecuta', async () => {
      const w = handoffWorld();
      const names = (permissions: string[]) =>
        w.toolRegistry.getAgentDefinitions(permissions, {}).map((d) => d.function.name);
      expect(names(ANA.permissions)).toContain(TOOL);
      expect(names(without.permissions)).not.toContain(TOOL);
      await expect(w.render({ context: 'customers' }, without)).rejects.toBeDefined();
      expect(w.blocks.create).not.toHaveBeenCalled();
    });

    it('cuando import_status manda al Importador, dice que se muestre con esta tarjeta', async () => {
      const w = handoffWorld();
      const { run } = await w.ready(customers(501));
      const status = await w.status(run.public_id, ANA, { conversationId: 77, invokingAgentKey: 'vex' });
      expect(status.requires_importer).toBe(true);
      expect(status.next_step).toContain(TOOL);
      const vexi = await w.status(run.public_id, ANA, { conversationId: 77, invokingAgentKey: 'vexi' });
      // SP17: Vexi writes the link in its message; the block is not hers.
      expect(vexi.handoff.url).toBe(`/admin/settings/imports/${run.public_id}?from=vexi&conversation=77`);
      expect(vexi.next_step).toMatch(/si no, copia handoff\.url/);
    });
  });

  it('antes de O5 no se ofrece a nadie', () => {
    const { toolRegistry } = handoffWorld();
    expect(toolRegistry.getAgentDefinitions(ANA.permissions, {}).map((d) => d.function.name)).not.toContain(TOOL);
  });
});
