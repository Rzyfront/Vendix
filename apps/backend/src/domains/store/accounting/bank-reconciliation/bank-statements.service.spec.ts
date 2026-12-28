import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors';
import {
  BankReconciliationWorld,
  ORGANIZATION,
  SISTER_STORE,
  STORE,
} from '../../../../testing/bank-reconciliation.fixture';
import {
  SYNTHETIC_ACCOUNT,
  SYNTHETIC_ROWS,
  syntheticPdf,
  syntheticWorkbook,
  syntheticZip,
  walletStatementPages,
} from '../../../../testing/bank-statement.fixture';
import { BankAccountsController } from './bank-accounts.controller';
import { hidePersonalData } from './statement-ai-reader.service';

/** QUI-1330 · E1 — extractos sintéticos sobre la base en memoria. */
describe('Subir el extracto en PDF o Excel (interruptor encendido)', () => {
  let world: BankReconciliationWorld;
  let pdf: Buffer;

  const as = (context: Record<string, unknown> = {}) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      organization_id: ORGANIZATION,
      store_id: STORE,
      user_id: 3,
      is_owner: true,
      is_super_admin: false,
      roles: ['owner'],
      ...context,
    } as any);
  const code = (error: { code: string }) => ({ errorCode: error.code });
  const account = (overrides = {}) =>
    world.account({
      account_number: SYNTHETIC_ACCOUNT,
      bank_name: 'Nequi',
      ...overrides,
    });
  const load = (file = pdf, name = 'e.pdf', options = {}) =>
    world.uploads.importStatement(100, file, name, undefined, options);
  const look = (file = pdf, name = 'e.pdf', options = {}): Promise<any> =>
    world.uploads.previewImport(100, file, name, undefined, options);
  const rows = () => world.tables.bank_transactions;
  const statements = () => world.tables.bank_statements;

  beforeAll(async () => {
    pdf = await syntheticPdf(walletStatementPages());
  });
  beforeEach(() => {
    world = new BankReconciliationWorld();
    as();
  });
  afterEach(() => jest.restoreAllMocks());

  it('la revisión muestra banco, cuenta, periodo y saldos, y no guarda nada', async () => {
    account();
    expect(await look()).toMatchObject({
      total_parsed: 3,
      new_transactions: 3,
      opening_balance: 1000,
      closing_balance: 21200,
      statement: {
        bank: { code: 'nequi' },
        account_check: 'match',
        period_start: '2026-11-01',
        period_end: '2026-11-30',
        read_method: 'rules',
        credits: 20500,
        debits: 300,
        gap: 0,
        problem: null,
      },
    });
    expect([rows(), statements()]).toEqual([[], []]);
    expect(world.files.size).toBe(0);
  });

  it('carga los movimientos y guarda el original una sola vez', async () => {
    account();
    await expect(load()).resolves.toMatchObject({ imported: 3 });
    expect(rows().map((row) => [row.amount, row.type])).toEqual([
      [500, 'credit'],
      [300, 'debit'],
      [20000, 'credit'],
    ]);
    expect(statements()).toMatchObject([
      { status: 'imported', imported_count: 3, bank_code: 'nequi' },
    ]);
    expect(rows().every((row) => row.bank_statement_id === 1)).toBe(true);
    const [[key, stored]] = [...world.files];
    expect(stored).toEqual(pdf);
    // Ni el nombre del archivo ni la cuenta van en la ruta.
    expect(key).toMatch(/\/bank-statements\/[0-9a-f-]{36}\.pdf$/);

    await expect(load()).resolves.toMatchObject({
      imported: 0,
      duplicates_skipped: 3,
    });
    expect([rows().length, statements().length, world.files.size]).toEqual([
      3, 1, 1,
    ]);
  });

  it('Excel y ZIP pasan por la misma prueba de saldos', async () => {
    account();
    const book = syntheticWorkbook([
      ['Fecha', 'Concepto', 'Valor', 'Saldo'],
      ['03/11/2026', 'Ingreso', 500, 1500],
      ['10/11/2026', 'Compra', -300, 1200],
    ]);
    await expect(
      load(syntheticZip({ 'e.xlsx': book }), 'e.zip'),
    ).resolves.toMatchObject({ imported: 2 });
  });

  it('la clave del PDF abre el archivo y no queda guardada en ningún lado', async () => {
    account();
    const secret = 'clave-de-prueba';
    const locked = await syntheticPdf(walletStatementPages(), secret);
    await expect(look(locked)).rejects.toMatchObject(
      code(ErrorCodes.BANK_STATEMENT_PASSWORD_REQUIRED),
    );
    await load(locked, 'e.pdf', { password: secret });
    expect(rows()).toHaveLength(3);
    expect(JSON.stringify(world.tables)).not.toContain(secret);
  });

  describe('prueba de saldos', () => {
    it('si no cuadra, no carga nada y dice el día', async () => {
      account();
      const [first, , last] = SYNTHETIC_ROWS;
      const incomplete = await syntheticPdf(
        walletStatementPages([first, last]),
      );
      expect((await look(incomplete)).statement).toMatchObject({
        gap: 300,
        break_at: '2026-11-28',
        problem: 'balances_mismatch',
      });
      await expect(load(incomplete)).rejects.toMatchObject(
        code(ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED),
      );
      expect([rows().length, statements().length, world.files.size]).toEqual([
        0, 0, 0,
      ]);
    });

    it('si el archivo no trae saldos, los escribe la persona', async () => {
      account();
      const book = syntheticWorkbook([
        ['Fecha', 'Concepto', 'Valor'],
        ['03/11/2026', 'Ingreso', 500],
        ['10/11/2026', 'Compra', -300],
      ]);
      expect((await look(book, 'e.xlsx')).statement.problem).toBe(
        'balances_missing',
      );
      const wrong = { opening_balance: 1000, closing_balance: 1300 };
      await expect(load(book, 'e.xlsx', wrong)).rejects.toMatchObject(
        code(ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED),
      );
      await expect(
        load(book, 'e.xlsx', { ...wrong, closing_balance: 1200 }),
      ).resolves.toMatchObject({ imported: 2 });
    });

    it('con líneas sin leer, escribir otro saldo no esconde lo que falta', async () => {
      account();
      const [first, ...rest] = SYNTHETIC_ROWS;
      const file = await syntheticPdf(
        walletStatementPages([{ ...first, date: '03/11/26' }, ...rest]),
      );
      const { opening_balance, closing_balance, statement, errors } =
        await look(file);
      expect(errors).toHaveLength(1);
      expect(statement).toMatchObject({
        problem: 'balances_mismatch',
        balances_locked: { opening: true, closing: true },
      });
      await expect(
        load(file, 'e.pdf', {
          opening_balance,
          closing_balance: closing_balance + statement.gap,
        }),
      ).rejects.toMatchObject(code(ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED));
      expect(rows()).toEqual([]);
    });

    it('sin líneas rechazadas, un saldo mal leído se puede corregir', async () => {
      account();
      const { statement } = await look();
      expect(statement.balances_locked).toEqual({
        opening: false,
        closing: false,
      });
    });

    it('una fila con año corto deja el extracto sin cargar', async () => {
      account();
      const [first, ...rest] = SYNTHETIC_ROWS;
      const file = await syntheticPdf(
        walletStatementPages([{ ...first, date: '03/11/26' }, ...rest]),
      );
      expect((await look(file)).errors).toEqual([
        expect.stringContaining('año con cuatro cifras'),
      ]);
      await expect(load(file)).rejects.toBeDefined();
      expect(rows()).toEqual([]);
    });
  });

  it.each([
    [{ account_number: '3000000002' }, 'account_mismatch'],
    [{ account_number: '12', bank_name: 'BBVA' }, 'bank_mismatch'],
  ])('un extracto de otra cuenta no se carga: %j', async (own, problem) => {
    account(own);
    expect((await look()).statement.problem).toBe(problem);
    await expect(load()).rejects.toMatchObject(
      code(ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED),
    );
    expect(rows()).toEqual([]);
  });

  it('una cuenta con «Otro» no se marca como de otro banco (QUI-1461)', async () => {
    account({ account_number: '12', bank_name: 'BBVA', bank_code: 'otro' });
    expect((await look()).statement).toMatchObject({ other_bank: null });
    expect((await look()).statement.problem).not.toBe('bank_mismatch');
  });

  describe('otro banco nombrado en el archivo', () => {
    const book = (above: string, below: string) =>
      syntheticWorkbook([
        [above],
        ['Fecha', 'Concepto', 'Valor', 'Saldo'],
        ['03/11/2026', 'Ingreso', 500, 1500],
        ['10/11/2026', 'Compra', -300, 1200],
        [below],
      ]);

    it('en publicidad, fuera del encabezado: avisa y deja cargar', async () => {
      account({ bank_name: 'Banco de Bogotá' });
      const file = book('Extracto', 'Ahora puedes enviar plata a Nequi');
      expect((await look(file, 'e.xlsx')).statement).toMatchObject({
        problem: null,
        other_bank: 'Nequi',
      });
      await expect(load(file, 'e.xlsx')).resolves.toMatchObject({
        imported: 2,
      });
    });

    it('en el encabezado: no deja cargar', async () => {
      account({ bank_name: 'Banco de Bogotá' });
      expect(
        (await look(book('Extracto Nequi', ''), 'e.xlsx')).statement,
      ).toMatchObject({ problem: 'bank_mismatch', other_bank: null });
    });

    it('si es el banco de la cuenta, no avisa', async () => {
      account();
      expect(
        (await look(book('Extracto', 'Nequi'), 'e.xlsx')).statement,
      ).toMatchObject({ problem: null, other_bank: null });
    });
  });

  it('el mismo mes en otro formato: avisa y no lo carga dos veces', async () => {
    account();
    await load();
    const book = syntheticWorkbook([
      ['Fecha', 'Concepto', 'Valor', 'Saldo'],
      ['03/11/2026', 'ABONO 1', 500, 1500],
      ['10/11/2026', 'CARGO 1', -300, 1200],
      ['11/11/2026', 'ABONO 2', 50, 1250],
    ]);
    expect((await look(book, 'e.xlsx')).statement.similar).toBe(2);
    await expect(load(book, 'e.xlsx')).resolves.toMatchObject({
      imported: 1,
      duplicates_skipped: 2,
    });
    await expect(
      load(book, 'e.xlsx', { include_similar: true, similar_seen: 2 }),
    ).resolves.toMatchObject({ imported: 2 });
  });

  it('«son distintos» vale solo para los parecidos que la persona vio', async () => {
    account();
    const book = syntheticWorkbook([
      ['Fecha', 'Concepto', 'Valor', 'Saldo'],
      ['03/11/2026', 'ABONO 1', 500, 1500],
      ['10/11/2026', 'CARGO 1', -300, 1200],
    ]);
    const stored = (id: number, d: string, amount: number, type: any) =>
      world.line(id, d, amount, type, { description: `Otro ${id}` });
    stored(1, '2026-11-03', 500, 'credit');
    const { statement } = await look(book, 'e.xlsx');
    expect(statement.similar).toBe(1);
    // Entre la revisión y la confirmación entra otra carga.
    stored(2, '2026-11-10', 300, 'debit');
    for (const similar_seen of [1, undefined]) {
      await expect(
        load(book, 'e.xlsx', { include_similar: true, similar_seen }),
      ).rejects.toMatchObject(code(ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED));
    }
    expect([rows().length, world.files.size]).toEqual([2, 0]);
    await expect(
      load(book, 'e.xlsx', { include_similar: true, similar_seen: 2 }),
    ).resolves.toMatchObject({ imported: 2 });
  });

  describe('OFX con identificadores que el banco reutiliza', () => {
    const ofx = (...list: Array<[string, string, number]>) =>
      Buffer.from(
        `OFXHEADER:100\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>${list
          .map(
            ([id, day, amount]) =>
              `<STMTTRN><TRNTYPE>${amount > 0 ? 'CREDIT' : 'DEBIT'}<DTPOSTED>${day}<TRNAMT>${amount}<FITID>${id}<NAME>Movimiento</STMTTRN>`,
          )
          .join('')}</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`,
      );
    const put = (file: Buffer, total: number) =>
      load(file, 'e.ofx', { opening_balance: 0, closing_balance: total });
    const november = ofx(['1', '20261103', 500], ['1', '20261103', 700]);

    it('dos movimientos distintos entran los dos, y volver a subirlos no duplica', async () => {
      account();
      await expect(put(november, 1200)).resolves.toMatchObject({ imported: 2 });
      await expect(put(november, 1200)).resolves.toMatchObject({ imported: 0 });
      // El mismo mes en otro orden sigue siendo lo mismo.
      await expect(
        put(ofx(['1', '20261103', 700], ['1', '20261103', 500]), 1200),
      ).resolves.toMatchObject({ imported: 0 });
      expect(rows().map((row) => Number(row.amount))).toEqual([500, 700]);
    });

    it('si el banco reinicia la numeración cada mes, lo nuevo entra', async () => {
      account();
      await put(november, 1200);
      for (const month of ['12', '11']) {
        await expect(
          put(ofx(['1', `2026${month}20`, 700]), 700),
        ).resolves.toMatchObject({ imported: 1 });
      }
      expect(new Set(rows().map((row) => row.external_id)).size).toBe(4);
    });

    it('mismo identificador, fecha, valor y sentido: es el mismo', async () => {
      account();
      await expect(
        put(ofx(['1', '20261103', 500], ['1', '20261103', 500]), 1000),
      ).resolves.toMatchObject({ imported: 1 });
      await expect(
        put(ofx(['1', '20261103', -500]), -500),
      ).resolves.toMatchObject({ imported: 1 });
    });
  });

  it('un título con el año no se toma como otra cuenta', async () => {
    account();
    const book = syntheticWorkbook([
      ['Estado de cuenta noviembre 2026'],
      ['Fecha', 'Concepto', 'Valor', 'Saldo'],
      ['03/11/2026', 'Ingreso', 500, 1500],
      ['10/11/2026', 'Compra', -300, 1200],
    ]);
    expect((await look(book, 'e.xlsx')).statement).toMatchObject({
      account_check: 'unknown',
      problem: null,
    });
    await expect(load(book, 'e.xlsx')).resolves.toMatchObject({ imported: 2 });
  });

  describe('otra persona carga el mismo mes en otro formato a la vez', () => {
    const meanwhile = () => {
      world.prisma.$queryRaw = async () => {
        if (rows().length === 0) {
          world.line(1, '2026-11-03', 500, 'credit', {
            description: 'ABONO',
            transaction_date: new Date(2026, 10, 3),
          });
          world.line(2, '2026-11-10', 300, 'debit', {
            description: 'CARGO',
            transaction_date: new Date(2026, 10, 10),
          });
        }
        return [];
      };
    };

    it('lo que entró mientras tanto no se duplica', async () => {
      account();
      meanwhile();
      await expect(load()).resolves.toMatchObject({
        imported: 1,
        duplicates_skipped: 2,
      });
      expect(rows()).toHaveLength(3);
    });

    it('«son distintos» no cubre los que la persona no vio', async () => {
      account();
      meanwhile();
      await expect(
        load(pdf, 'e.pdf', { include_similar: true, similar_seen: 0 }),
      ).rejects.toMatchObject(code(ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED));
      expect(rows()).toHaveLength(2);
      expect(world.files.size).toBe(0);
    });
  });

  it('si falla el guardado, no queda el archivo suelto', async () => {
    account();
    world.prisma.$transaction = async () => {
      throw new Error('db');
    };
    await expect(load()).rejects.toThrow('db');
    expect(world.files.size).toBe(0);
  });

  describe('original privado', () => {
    beforeEach(async () => {
      account();
      await load();
    });

    it('se baja con un enlace corto, queda registrado y se puede borrar', async () => {
      expect(await world.statements.list(100)).toMatchObject([
        { id: 1, has_file: true },
      ]);
      expect((await world.statements.download(1)).url).toContain('expira=120');
      await world.statements.removeFile(1);
      expect(world.files.size).toBe(0);
      expect(rows()).toHaveLength(3);
      expect(await world.statements.list(100)).toMatchObject([
        { id: 1, has_file: false },
      ]);
      await expect(world.statements.download(1)).rejects.toMatchObject(
        code(ErrorCodes.BANK_STATEMENT_NOT_FOUND),
      );
      expect(world.audit_log).toEqual([
        'bank_statement.download',
        'bank_statement.delete_file',
      ]);
    });

    it.each([
      ['lista', () => world.statements.list(100)],
      ['descarga', () => world.statements.download(1)],
      ['borrado', () => world.statements.removeFile(1)],
      ['revisión', () => look()],
      ['carga', () => load()],
    ])(
      'cuenta compartida: quien no es responsable no tiene %s',
      async (_, action) => {
        Object.assign(world.tables.bank_accounts[0], { store_id: null });
        as({ is_owner: false, roles: ['store_admin'] });
        await expect(action()).rejects.toMatchObject(
          code(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED),
        );
        expect(world.files.size).toBe(1);
      },
    );

    it('la cuenta de otra tienda no existe para esta', async () => {
      Object.assign(world.tables.bank_accounts[0], { store_id: SISTER_STORE });
      as({ is_owner: false, roles: ['store_admin'] });
      await expect(world.statements.download(1)).rejects.toBeDefined();
    });

    it('con el interruptor apagado no hay originales', async () => {
      world.enabled = false;
      await expect(world.statements.list(100)).rejects.toMatchObject(
        code(ErrorCodes.BANK_STATEMENT_NOT_FOUND),
      );
    });
  });

  // ─── T7 · la IA está simulada: no se llama a ningún modelo ─────────

  describe('lectura con IA', () => {
    let unknown: Buffer;
    const start = (file = unknown, options = {}) =>
      world.uploads.startAiReading(100, file, 'e.pdf', options);
    const run = () => world.runAiJob(world.ai_jobs[0].params);
    const page = [
      { text: 'Documento sintético de otro banco', x: 50, y: 50 },
      { text: 'Cuenta 3000000001 correo a@prueba.co', x: 50, y: 70 },
      { text: 'El tres de noviembre entraron 500', x: 50, y: 90 },
    ];
    const answer = (date = '03/11/2026') => ({
      tables: [
        {
          headers: ['Fecha', 'Descripción', 'Valor', 'Saldo'],
          rows: [
            [date, 'Ingreso', '500,00', '1.500,00'],
            ['10/11/2026', 'Compra', '-300,00', '1.200,00'],
          ],
        },
      ],
    });

    beforeAll(async () => {
      unknown = await syntheticPdf([page]);
    });
    beforeEach(() => {
      account();
      world.ai_answer = answer();
    });

    it.each([
      ['available', true, true],
      ['no_quota', true, false],
      ['off', false, true],
    ])('formato desconocido: dice si se puede leer (%s)', async (ai, on, quota) => {
      world.ai_active = on;
      world.ai_quota = quota;
      const error = await look(unknown).catch((e: any) => e);
      expect(error).toMatchObject(code(ErrorCodes.BANK_STATEMENT_NOT_RECOGNIZED));
      expect(error.getResponse()).toMatchObject({ details: { ai } });
      if (ai !== 'available') {
        await expect(start()).rejects.toMatchObject(
          code(ErrorCodes.BANK_STATEMENT_AI_UNAVAILABLE),
        );
      }
      expect([world.ai_jobs.length, world.ai_calls.length]).toEqual([0, 0]);
    });

    it('un extracto que las reglas leen no gasta IA', async () => {
      await expect(start(pdf)).rejects.toMatchObject(
        code(ErrorCodes.BANK_STATEMENT_AI_UNAVAILABLE),
      );
      expect(world.ai_jobs).toEqual([]);
    });

    it('lee, pasa por la misma prueba de saldos y carga', async () => {
      await start();
      await run();
      expect(await look(unknown)).toMatchObject({
        total_parsed: 2,
        opening_balance: 1000,
        closing_balance: 1200,
        statement: { read_method: 'ai', problem: null },
      });
      await expect(load(unknown)).resolves.toMatchObject({ imported: 2 });
      expect(statements()).toMatchObject([
        { status: 'imported', read_method: 'ai' },
      ]);
    });

    it.each([
      [{ account_number: '3000000002' }, 'account_mismatch', 'mismatch'],
      [{}, null, 'match'],
    ])('compara la cuenta del original: %j', async (own, problem, check) => {
      Object.assign(world.tables.bank_accounts[0], own);
      await start();
      await run();
      expect((await look(unknown)).statement).toMatchObject({
        account_check: check,
        problem,
      });
    });

    it('compara el banco del original', async () => {
      Object.assign(world.tables.bank_accounts[0], { account_number: '12' });
      const other = await syntheticPdf([
        [{ text: 'BBVA, documento sintético', x: 50, y: 30 }, ...page],
      ]);
      await start(other);
      await run();
      expect((await look(other)).statement.problem).toBe('bank_mismatch');
    });

    it('cuota de la tienda, sin datos de la persona, y un reintento no cobra otra vez', async () => {
      await start();
      await run();
      await run();
      expect(world.ai_calls).toHaveLength(1);
      expect(world.ai_calls[0]).toMatchObject({
        appKey: 'import_document_extract',
        planGate: 'state_only',
        poolDedupId: 'bank-statement:1:1',
      });
      const sent = JSON.stringify(world.ai_calls[0].messages);
      expect(sent).toContain('entraron 500');
      expect(sent).not.toMatch(/3000000001|prueba\.co/);
      // Nada del extracto viaja como variable: esas quedan en el registro.
      expect(world.ai_calls[0].variables).toBeUndefined();
    });

    it('la IA tampoco puede traer una fecha sin año completo', async () => {
      world.ai_answer = answer('03/11/26');
      await start();
      await run();
      expect((await look(unknown)).errors).toEqual([
        expect.stringContaining('año con cuatro cifras'),
      ]);
      await expect(load(unknown)).rejects.toBeDefined();
      expect(rows()).toEqual([]);
    });

    it('PDF con clave: se guarda el texto, no la clave, y se borra al leer', async () => {
      const secret = 'clave-de-prueba';
      const locked = await syntheticPdf([page], secret);
      await start(locked, { password: secret });
      expect(JSON.stringify([world.ai_jobs, world.tables])).not.toContain(
        secret,
      );
      const text = [...world.files].find(([key]) => key.endsWith('.json'));
      expect(text?.[1].toString()).not.toMatch(/3000000001|prueba\.co/);
      await run();
      expect([...world.files.keys()]).toEqual([
        expect.stringMatching(/\.pdf$/),
      ]);
    });

    it('si la IA falla, queda marcado y no carga nada', async () => {
      world.ai_answer = new Error('sin respuesta');
      await start();
      await expect(run()).rejects.toThrow('sin respuesta');
      expect(statements()).toMatchObject([{ status: 'failed' }]);
      expect(rows()).toEqual([]);
    });
  });

  it('ocultar datos no toca las filas de movimientos', () => {
    const row = '03/11/2026 | Pago REF 900000001 | $-1.234.567,00';
    expect(hidePersonalData(row)).toBe(row);
    expect(hidePersonalData('C.C. 1.000.000.001')).toBe('C.C. [oculto]');
  });

  // ─── MINOR 3 ───────────────────────────────────────────────────────

  describe('saldos de la cuenta compartida en «Bancos»', () => {
    const list = async (): Promise<any[]> => {
      const response: any = await new BankAccountsController(
        {
          findAll: async () => world.tables.bank_accounts,
          findOne: async () => world.tables.bank_accounts[0],
        } as any,
        { success: (data: unknown) => ({ data }) } as any,
        world.access,
      ).findAll({} as any);
      return response.data;
    };
    const seed = () => {
      account({ store_id: null, current_balance: 900, opening_balance: 100 });
      account({ id: 101, current_balance: 50, opening_balance: 5 });
    };
    const cashier = { is_owner: false, roles: ['store_admin'] };

    it('quien no la concilia no recibe los saldos; los de su tienda, sí', async () => {
      seed();
      as(cashier);
      expect(await list()).toMatchObject([
        { current_balance: null, opening_balance: null },
        { current_balance: 50, opening_balance: 5 },
      ]);
    });

    it.each([
      ['el responsable', {}, true],
      ['cualquiera con el interruptor apagado', cashier, false],
    ])('%s los recibe', async (_, context, enabled) => {
      seed();
      world.enabled = enabled;
      as(context);
      expect(await list()).toMatchObject([
        { current_balance: 900, opening_balance: 100 },
        { current_balance: 50 },
      ]);
    });
  });
});
