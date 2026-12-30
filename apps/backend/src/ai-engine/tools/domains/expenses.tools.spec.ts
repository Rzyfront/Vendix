import { ErrorCodes, VendixHttpException } from '@common/errors';
import { createExpenseTools, ExpenseToolDeps } from './expenses.tools';
import { RegisteredTool } from '../interfaces/tool.interface';

/**
 * Paso 8 (vex-agent) — contrato expenses: 2 reads + 2 writes.
 *
 * Patrón canónico T4: happy/sad con sad sin tocar deps, literales con
 * `toEqual`, `{error, next_step}` en ES, permiso por tool, `readOnly` en
 * reads y `requiresConfirmation` + `preview` con sujeto humano en writes.
 */
describe('expenses.tools · gastos', () => {
  const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11 };

  const PENDING = {
    id: 9,
    description: 'Compra de insumos',
    amount: 250000,
    state: 'pending',
    expense_date: '2026-09-30',
  };
  const APPROVED = { ...PENDING, state: 'approved' };

  function buildTools(overrides: Record<string, any> = {}) {
    const deps = {
      expensesService: {
        findAll: jest.fn().mockResolvedValue({
          data: [PENDING],
          meta: { total: 1, page: 1, limit: 10, total_pages: 1 },
        }),
        findOne: jest.fn().mockResolvedValue(PENDING),
        create: jest.fn().mockResolvedValue({ ...PENDING, id: 10 }),
      },
      expenseFlowService: {
        previewApproval: jest
          .fn()
          .mockResolvedValue({ held: null, will_request: false }),
        approve: jest.fn().mockResolvedValue(APPROVED),
      },
      ...overrides,
    } as any;
    const tools = createExpenseTools(deps as ExpenseToolDeps);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    return { deps: deps as any, tools, byName };
  }

  function run(tool: RegisteredTool, args: Record<string, any> = {}) {
    return tool.handler!(args, CONTEXT).then((raw) => JSON.parse(raw));
  }

  function preview(tool: RegisteredTool, args: Record<string, any> = {}) {
    return tool.preview!(args, CONTEXT);
  }

  it('expone 2 reads + 2 writes con permisos del endpoint equivalente', () => {
    const { tools } = buildTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['approve_expense', 'create_expense', 'get_expense', 'list_expenses'].sort(),
    );
    const perms = Object.fromEntries(
      tools.map((t) => [t.name, t.requiredPermissions]),
    );
    expect(perms).toEqual({
      list_expenses: ['store:expenses:read'],
      get_expense: ['store:expenses:read'],
      create_expense: ['store:expenses:create'],
      approve_expense: ['store:expenses:approve'],
    });
    expect(
      tools.find((t) => t.name === 'list_expenses')!.readOnly,
    ).toBe(true);
    expect(tools.find((t) => t.name === 'get_expense')!.readOnly).toBe(
      true,
    );
    for (const name of ['create_expense', 'approve_expense']) {
      const tool = tools.find((t) => t.name === name)!;
      expect(tool.requiresConfirmation).toBe(true);
      expect(typeof tool.preview).toBe('function');
    }
  });

  it('list_expenses filtra por estado', async () => {
    const { deps, byName } = buildTools();
    const out = await run(byName.list_expenses, { state: 'pending' });
    expect(out.data).toEqual([PENDING]);
    expect(deps.expensesService.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ state: 'pending' }),
    );
  });

  it('list_expenses dice el total real cuando hay más páginas', async () => {
    const { deps, byName } = buildTools();
    deps.expensesService.findAll.mockResolvedValueOnce({
      data: [PENDING],
      meta: { total: 30, page: 1, limit: 10, total_pages: 3 },
    });
    const out = await run(byName.list_expenses, {});
    expect(out.total).toBe(30);
    expect(out.has_more).toBe(true);
    expect(out.aviso).toContain('page=2');
  });

  it('los correos solo salen con detail en get_expense y nunca en la lista', async () => {
    const { deps, byName } = buildTools();
    const expense = {
      ...PENDING,
      created_by_user: { id: 1, first_name: 'Ana', email: 'ana@tienda.co' },
    };
    deps.expensesService.findOne.mockResolvedValue(expense);
    deps.expensesService.findAll.mockResolvedValue({
      data: [expense],
      meta: { total: 1, page: 1, limit: 10 },
    });
    const list = await run(byName.list_expenses, {});
    expect(JSON.stringify(list)).not.toContain('ana@tienda.co');
    const short = await run(byName.get_expense, { expense_id: 9 });
    expect(JSON.stringify(short)).not.toContain('ana@tienda.co');
    expect(short.state).toBe('pending');
    const full = await run(byName.get_expense, { expense_id: 9, detail: true });
    expect(full.created_by_user.email).toBe('ana@tienda.co');
  });

  it('list_expenses rechaza date_from inválida sin tocar deps', async () => {
    const { deps, byName } = buildTools();
    const out = await run(byName.list_expenses, { date_from: 'ayer' });
    expect(out).toEqual({
      error: 'date_from inválido: ayer.',
      next_step: 'Usa formato YYYY-MM-DD.',
    });
    expect(deps.expensesService.findAll).not.toHaveBeenCalled();
  });

  it('create_expense previsualiza con sujeto humano y registra en pending', async () => {
    const { deps, byName } = buildTools();
    const args = {
      amount: 250000,
      expense_date: '2026-09-30',
      description: 'Compra de insumos',
    };
    const prev = await preview(byName.create_expense, args);
    expect(prev.status).toBe('ok');
    expect(prev.target).toContain('Compra de insumos');
    expect(prev.target).toContain('$250000');
    const out = await run(byName.create_expense, args);
    expect(out.expense_id).toBe(10);
    expect(deps.expensesService.create).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 250000 }),
    );
  });

  it('create_expense rechaza monto cero sin tocar deps', async () => {
    const { deps, byName } = buildTools();
    const out = await run(byName.create_expense, {
      amount: 0,
      expense_date: '2026-09-30',
    });
    expect(out.error).toContain('mayor que cero');
    expect(out.next_step).toBeDefined();
    expect(deps.expensesService.create).not.toHaveBeenCalled();
  });

  it('approve_expense exige pending en preview y handler', async () => {
    const { deps, byName } = buildTools({
      expensesService: {
        findOne: jest.fn().mockResolvedValue(APPROVED),
      },
      expenseFlowService: { approve: jest.fn() },
    });
    const prev = await preview(byName.approve_expense, { expense_id: 9 });
    expect(prev.status).toBe('error');
    expect(prev.message).toContain('pendiente (pending)');
    const out = await run(byName.approve_expense, { expense_id: 9 });
    expect(out.error).toContain('ya no está pendiente');
    expect(deps.expenseFlowService.approve).not.toHaveBeenCalled();
  });

  it('approve_expense aprueba desde pending', async () => {
    const { deps, byName } = buildTools();
    const prev = await preview(byName.approve_expense, { expense_id: 9 });
    expect(prev.status).toBe('ok');
    expect(prev.target).toContain('Compra de insumos');
    deps.expensesService.findOne
      .mockResolvedValueOnce(PENDING)
      .mockResolvedValueOnce(APPROVED);
    const out = await run(byName.approve_expense, { expense_id: 9 });
    expect(out).toEqual({
      resumen: 'gasto #9 — Compra de insumos aprobado.',
      expense_id: 9,
      estado: 'approved',
      verificado: true,
      quedo: { estado: 'approved', monto: 250000 },
    });
    expect(deps.expenseFlowService.approve).toHaveBeenCalledWith(9, {});
  });

  it('approve_expense: si ya espera aprobación, no pide otra', async () => {
    const { deps, byName } = buildTools();
    deps.expenseFlowService.previewApproval.mockResolvedValue({
      held: 'Pendiente de aprobación (Gastos): solicitud G-1.',
      will_request: false,
    });
    const prev = await preview(byName.approve_expense, { expense_id: 9 });
    expect(prev.status).toBe('error');
    expect(prev.message).toContain('solicitud G-1');
  });

  it('approve_expense: con un flujo que lo gobierna, la tarjeta dice que solo envía la solicitud', async () => {
    const { deps, byName } = buildTools();
    deps.expenseFlowService.previewApproval.mockResolvedValue({
      held: null,
      will_request: true,
    });
    const prev = await preview(byName.approve_expense, { expense_id: 9 });
    expect(prev.status).toBe('warning');
    expect(prev.target).toContain('Pedir aprobación');
    expect(JSON.stringify(prev.changes)).not.toContain('approved');
  });

  it('approve_expense: con flujo, la solicitud enviada no se responde como error', async () => {
    const { deps, byName } = buildTools();
    deps.expenseFlowService.approve.mockRejectedValue(
      new VendixHttpException(
        ErrorCodes.WORKFLOW_APPROVAL_PENDING,
        'Pendiente de aprobación (Gastos): solicitud G-1.',
      ),
    );
    const out = await run(byName.approve_expense, { expense_id: 9 });
    expect(out.error).toBeUndefined();
    expect(out.resumen).toMatch(/Solicitud de aprobación enviada.*sigue pendiente/);
    expect(out.detalle).toContain('solicitud G-1');
    expect(out.quedo.estado).toBe('pending');
  });

  it.each([
    ['rechazada', ErrorCodes.WORKFLOW_APPROVAL_REJECTED, /rechazada/],
    ['ya usada', ErrorCodes.WORKFLOW_APPROVAL_USED, /ya se usó/],
  ])('approve_expense: una aprobación %s sí es un error', async (_name, code, message) => {
    const { deps, byName } = buildTools();
    deps.expenseFlowService.approve.mockRejectedValue(new VendixHttpException(code));
    expect((await run(byName.approve_expense, { expense_id: 9 })).error).toMatch(message);
  });

  describe('approve_expense: gasto importado anterior a los saldos iniciales (u5-41)', () => {
    const before = (will_request = false) => {
      const built = buildTools();
      built.deps.expenseFlowService.previewApproval.mockResolvedValue({
        held: null,
        will_request,
        opening_cutoff: '2026-12-31',
      });
      return built;
    };
    const TEXT =
      'Este gasto es anterior a tus saldos iniciales (corte 31/12/2026). Si ya está incluido, anúlalo. Si no, continúa.';

    it.each([[{}], [{ opening_cutoff: '2026-06-30' }], [{ opening_cutoff: true }]])(
      'sin la respuesta de la persona para ese corte (%j) no hay tarjeta que aprobar: se lo pregunta',
      async (args) => {
        const { byName } = before();
        const prev = await preview(byName.approve_expense, { expense_id: 9, ...args });
        expect(prev.status).toBe('error');
        expect(prev.message).toContain(TEXT);
        expect(prev.message).toContain('no respondas por ella');
      },
    );

    it.each([[false], [true]])('con ella, la tarjeta lo dice y la persona la confirma (con flujo: %s)', async (flow) => {
      const { byName } = before(flow);
      const prev = await preview(byName.approve_expense, { expense_id: 9, opening_cutoff: '2026-12-31' });
      expect(prev.status).toBe('warning');
      expect(prev.message).toContain(TEXT);
      expect(prev.changes).toContainEqual(
        expect.objectContaining({ field: 'opening_cutoff', to: 'No incluyen este gasto (corte 31/12/2026)' }),
      );
      expect(byName.approve_expense.requiresConfirmation).toBe(true);
    });

    it('la respuesta llega al servicio; sin ella, el servicio decide', async () => {
      const { deps, byName } = before();
      await run(byName.approve_expense, { expense_id: 9, opening_cutoff: '2026-12-31' });
      expect(deps.expenseFlowService.approve).toHaveBeenLastCalledWith(9, { opening_cutoff: '2026-12-31' });
      deps.expenseFlowService.approve.mockRejectedValue(
        new VendixHttpException(ErrorCodes.EXPENSE_BEFORE_OPENING_BALANCE, TEXT),
      );
      const out = await run(byName.approve_expense, { expense_id: 9 });
      expect(out.error).toContain(TEXT);
      expect(out.verificado).toBeUndefined();
    });
  });

  it('create_expense rechaza una categoría inexistente antes de aprobar', async () => {
    const { deps, byName } = buildTools();
    deps.expensesService.findAllCategories = jest
      .fn()
      .mockResolvedValue([{ id: 2, name: 'Arriendo' }]);
    const args = { amount: 100, expense_date: '2026-10-01' };
    expect(
      (await preview(byName.create_expense, { ...args, category_id: 99 })).status,
    ).toBe('error');
    const ok = await preview(byName.create_expense, { ...args, category_id: 2 });
    expect(ok.changes).toContainEqual(expect.objectContaining({ to: 'Arriendo' }));
  });
});
