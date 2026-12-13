import { createHash } from 'crypto';
import {
  CHAT_COMPLETIONS_ENDPOINT,
  CLASSIFIER_ALLOWED_HOSTS,
  ClassifierClientService,
  DECISIONS_ENDPOINT,
} from '../../../../ai-engine/classifier/classifier-client.service';
import type { ClassifierPayload } from '../contracts/import-target-handler.types';
import { CLASSIFIER_SAMPLE_ROWS } from '../contracts/import-decisions';
import { IMPORT_CLASSIFIER_PROFILE } from '../ai/import-ai.constants';
import { TableNormalizer } from '../normalize/table-normalizer';
import type { NormalizedTable } from '../normalize/normalize.types';
import {
  ClassifierPayloadBuilder,
  buildClassifierPayload,
  classifierPayloadSha256,
  isBuiltClassifierPayload,
  serializeClassifierPayload,
} from './payload-builder';

/**
 * D8 · §3.4: the only thing that leaves towards the external classifier is a
 * `ClassifierPayload` built here: masked headers, ≤ 5 non-empty masked rows,
 * personal columns replaced whole, no `#`, and nothing original left
 * (search by substring of every value).
 */

const normalizer = new TableNormalizer({ today: '2026-12-13' });

function table(rows: unknown[][]): NormalizedTable {
  const [first] = normalizer.normalize({
    table_key: 'hoja1',
    locator: 'Hoja1',
    rows,
  });
  return first;
}

/** Every value that must never leave, split in the pieces a leak would show. */
function leaks(serialized: string, values: string[]): string[] {
  return values.filter((v) => v.trim() && serialized.includes(v));
}

// ─── Fixture «20 columnas personales» (prueba de fuego, §3.4 regla 11) ───────

const PERSONAL_HEADERS = [
  'Nombre completo',
  'Primer nombre',
  'Apellidos',
  'Correo',
  'Correo alterno',
  'Teléfono',
  'Celular',
  'WhatsApp',
  'Cédula',
  'NIT',
  'Documento',
  'Dirección',
  'Domicilio',
  'Contacto',
  'Cliente',
  'Responsable',
  'Beneficiario',
  'Titular',
  'Notas',
  'Referencia personal',
];

function personRow(i: number): string[] {
  const names = ['Juan Pérez', 'María López', 'Andrés Gómez', 'Carlos Rodríguez', 'Ana Martínez', 'José Hernández', 'Laura Díaz', 'Pedro Sánchez'];
  const first = ['Juan', 'María', 'Andrés', 'Carlos', 'Ana', 'José', 'Laura', 'Pedro'];
  const last = ['Pérez Ruiz', 'López Castro', 'Gómez Vargas', 'Rodríguez Mejía', 'Martínez Ortiz', 'Hernández Rojas', 'Díaz Suárez', 'Sánchez Mora'];
  const n = String(i);
  return [
    names[i],
    first[i],
    last[i],
    `persona${n}.cliente@correo.co`,
    `alterno${n}@empresa.com.co`,
    `60174${n}5432`.slice(0, 10),
    `30012345${n}7`.slice(0, 10),
    `+57 315 44${n} 1199`,
    `10324567${n}9`,
    `90012345${n}-7`,
    `CC 5216${n}789`,
    `Calle ${10 + i} # ${20 + i}-${30 + i} Barrio Centro`,
    `Carrera ${40 + i} No. ${50 + i}-${60 + i}`,
    names[(i + 1) % 8],
    names[(i + 2) % 8],
    names[(i + 3) % 8],
    names[(i + 4) % 8],
    names[(i + 5) % 8],
    `Llamar a ${names[(i + 6) % 8]} al 31${n}5551234`,
    `${names[(i + 7) % 8]} ${`31${n}6667788`}`,
  ];
}

describe('ClassifierPayloadBuilder · prueba de fuego (20 columnas personales)', () => {
  const rows = Array.from({ length: 8 }, (_, i) => personRow(i));
  const input = table([PERSONAL_HEADERS, ...rows]);
  const payload = buildClassifierPayload({
    table_id: 'hoja1',
    table: input,
    questions: [{ id: 'target', kind: 'target', options: ['customers', 'suppliers'] }],
  });
  const serialized = serializeClassifierPayload(payload);

  it('ningún valor original aparece en la carga útil serializada (búsqueda de subcadena)', () => {
    const values = rows.flat();
    expect(leaks(serialized, values)).toEqual([]);
    // Pieces of every value too: names, user parts of e-mails, digit runs.
    const pieces = values.flatMap((v) => [
      ...v.split(/[\s,@.+#-]+/).filter((p) => /\d{4,}/.test(p) || /^[A-ZÁÉÍÓÚ][a-záéíóúñ]{3,}$/.test(p)),
    ]);
    const allowed = new Set(['Calle', 'Carrera', 'Barrio', 'Centro', 'Llamar']);
    expect(leaks(serialized, pieces.filter((p) => !allowed.has(p)))).toEqual([]);
  });

  it('nunca más de 5 filas; los encabezados viajan normalizados', () => {
    expect(payload.sample.length).toBe(CLASSIFIER_SAMPLE_ROWS);
    expect(payload.headers).toHaveLength(20);
    expect(payload.headers[0]).toBe('Nombre completo');
  });

  it('las columnas personales van enteras en masked_columns y sin «#»', () => {
    // Every personal-typed column is replaced whole (rule 3).
    for (const column of input.columns.filter((c) => c.personal))
      expect(payload.masked_columns).toContain(column.index);
    expect(serialized).not.toContain('#');
  });
});

describe('ClassifierPayloadBuilder · encabezados', () => {
  it('un encabezado con correo, documento o nombre se enmascara como una celda', () => {
    const payload = buildClassifierPayload({
      table_id: 'hoja1',
      table: table([
        ['Ventas juan@x.co', 'Saldo 1032456789', 'Cuenta María López', 'Producto'],
        ['100', '200', '300', 'Arroz'],
        ['150', '250', '350', 'Azúcar'],
      ]),
      questions: [],
    });
    expect(payload.headers).toEqual([
      'Ventas [EMAIL]',
      'Saldo [NUM-10]',
      // §3.4: a 2–4 word unit with a dictionary name is replaced whole.
      '[NOMBRE]',
      'Producto',
    ]);
    const serialized = serializeClassifierPayload(payload);
    for (const value of ['juan@x.co', '1032456789', 'María', 'López'])
      expect(serialized).not.toContain(value);
  });
});

describe('ClassifierPayloadBuilder · fixture «proveedores mixtos» (1 persona natural en 5 filas, 20 %)', () => {
  const companies = [
    'Distribuidora El Sol SAS',
    'Alimentos del Valle Ltda',
    'Comercializadora Andina S.A.S.',
    'Lácteos La Pradera S.A.',
  ];
  const person = 'Martha Lucía Ramírez';
  const payload = buildClassifierPayload({
    table_id: 'proveedores',
    table: table([
      ['Proveedor', 'SKU', 'Producto', 'Precio'],
      [companies[0], '12345678', 'Arroz Diana 500 g', '4500'],
      [companies[1], '23456789', 'Aceite 900 ml', '12000'],
      [person, '34567890', 'Panela 1 kg', '3800'],
      [companies[2], '45678901', 'Café 250 g', '9900'],
      [companies[3], '56789012', 'Leche 1 l', '4200'],
    ]),
    questions: [],
  });
  const serialized = serializeClassifierPayload(payload);

  it('el nombre de la persona sale como [NOMBRE] y las 4 razones sociales sí aparecen', () => {
    expect(payload.sample[2][0]).toBe('[NOMBRE]');
    expect(serialized).not.toContain('Martha');
    expect(serialized).not.toContain('Ramírez');
    for (const company of companies) expect(serialized).toContain(company);
    // 20 % < 30 %: the column itself is not masked whole.
    expect(payload.masked_columns).not.toContain(0);
  });

  it('un SKU de 8 dígitos sale como [NUM-8] y los precios y productos se conservan', () => {
    expect(payload.sample.map((r) => r[1])).toEqual(Array(5).fill('[NUM-8]'));
    expect(payload.sample[0][2]).toBe('Arroz Diana 500 g');
    expect(payload.sample[0][3]).toBe('4500');
  });
});

describe('ClassifierPayloadBuilder · reglas de columna y de muestra', () => {
  it('≥ 30 % de nombres en una columna sin semántica personal → columna entera', () => {
    const payload = buildClassifierPayload({
      table_id: 't',
      table: table([
        ['Proveedor', 'Valor'],
        ['Distribuidora El Sol SAS', '100'],
        ['Juan Pérez', '200'],
        ['Ana Gómez', '300'],
        ['Alimentos del Valle Ltda', '400'],
        ['Comercializadora Andina SAS', '500'],
      ]),
      questions: [],
    });
    expect(payload.masked_columns).toContain(0);
    expect(payload.sample.map((r) => r[0])).toEqual(Array(5).fill('[NOMBRE]'));
  });

  it('columna «Color» con «Rosa» se conserva y «Contacto» con «Carlos» se enmascara', () => {
    const payload = buildClassifierPayload({
      table_id: 't',
      table: table([
        ['Producto', 'Color', 'Contacto'],
        ['Camiseta', 'Rosa', 'Carlos'],
        ['Pantalón', 'Azul', 'Andrés'],
      ]),
      questions: [],
    });
    expect(payload.sample.map((r) => r[1])).toEqual(['Rosa', 'Azul']);
    expect(payload.sample.map((r) => r[2])).toEqual(['[NOMBRE]', '[NOMBRE]']);
    expect(payload.masked_columns).toEqual([2]);
  });

  it('[NIT-<n>] solo con semántica document; [NUM-<n>] en las demás; ningún dígito del valor', () => {
    const payload = buildClassifierPayload({
      table_id: 't',
      table: table([
        ['NIT', 'Código interno'],
        ['900123456-7', '1032456789'],
        ['800765432-1', '9876543210'],
      ]),
      questions: [],
    });
    expect(payload.sample).toEqual([
      ['[NIT-10]', '[NUM-10]'],
      ['[NIT-10]', '[NUM-10]'],
    ]);
    const digits = serializeClassifierPayload(payload)
      .replace(/\[(?:NIT|NUM)-\d+\]/g, '')
      .replace(/"masked_columns":\[[\d,]*\]/, '')
      .replace(/\D/g, '');
    expect(digits).toBe('');
  });

  it('las 5 primeras filas no vacías, nunca filas de totales; celdas ≤ 80 caracteres', () => {
    const long = 'Descripción larga '.repeat(10);
    const t = table([
      ['Producto', 'Cantidad'],
      ['Arroz', '1'],
      ['', ''],
      ['Azúcar', '2'],
      ['Sal', '3'],
      [long, '4'],
      ['Café', '5'],
      ['Panela', '6'],
      ['Total', '21'],
    ]);
    // The normalizer already drops blanks and totals; a defensive copy keeps
    // the builder honest even when handed a raw empty row.
    t.rows.splice(1, 0, { row_number: 99, cells: [{ raw: '', value: null }, { raw: '  ', value: null }] });
    const payload = buildClassifierPayload({ table_id: 't', table: t, questions: [] });
    expect(payload.sample.map((r) => r[0].slice(0, 6))).toEqual([
      'Arroz',
      'Azúcar',
      'Sal',
      'Descri',
      'Café',
    ]);
    for (const r of payload.sample) for (const c of r) expect(c.length).toBeLessThanOrEqual(80);
  });

  it('table_id y opciones de las preguntas también salen enmascarados', () => {
    const payload = buildClassifierPayload({
      table_id: 'Clientes Juan Pérez',
      table: table([['Producto'], ['Arroz']]),
      questions: [{ id: 'q1', kind: 'format', column: 0, options: ["split ' talla '", 'none'] }],
    });
    expect(payload.table_id).toBe('[NOMBRE]');
    expect(payload.questions[0].options).toEqual(["split ' talla '", 'none']);
  });
});

describe('ClassifierPayloadBuilder · forma, registro y huella', () => {
  const build = () =>
    new ClassifierPayloadBuilder().build({
      table_id: 't',
      table: table([['Producto', 'Precio'], ['Arroz', '4500']]),
      questions: [{ id: 'target', kind: 'target', options: ['products'] }],
    });

  it('la carga útil queda congelada y registrada; un objeto armado a mano no lo está', () => {
    const payload = build();
    expect(isBuiltClassifierPayload(payload)).toBe(true);
    expect(Object.isFrozen(payload)).toBe(true);
    expect(Object.isFrozen(payload.sample[0])).toBe(true);
    const forged: ClassifierPayload = JSON.parse(JSON.stringify(payload));
    expect(isBuiltClassifierPayload(forged)).toBe(false);
  });

  it('serialización determinista y sha256 de exactamente lo que sale', () => {
    const a = build();
    const b = build();
    expect(serializeClassifierPayload(a)).toBe(serializeClassifierPayload(b));
    expect(classifierPayloadSha256(a)).toBe(
      createHash('sha256').update(serializeClassifierPayload(a)).digest('hex'),
    );
    expect(JSON.parse(serializeClassifierPayload(a))).toEqual({
      table_id: 't',
      headers: ['Producto', 'Precio'],
      sample: [['Arroz', '4500']],
      masked_columns: [],
      questions: [{ id: 'target', kind: 'target', options: ['products'] }],
    });
  });
});

// ─── K: el cliente acepta solo la carga útil construida (§3.4 reglas 9 y 10) ──

describe('ClassifierClientService.askPayload (K)', () => {
  const QUESTIONS = {
    target: {
      instructions: '¿A qué módulo va la tabla?',
      criteria: { customers: 'Clientes', suppliers: 'Proveedores' },
    },
  } as const;

  function appRow(provider: string, model = 'openai/gpt-4o-mini', baseUrl: string | null = null) {
    return {
      key: 'import_classifier',
      is_active: true,
      rate_limit: { max_calls_per_turn: 10 },
      retry_config: { max_retries: 0 },
      metadata: { timeout_ms: 1000, total_timeout_ms: 5000 },
      config: {
        provider,
        model_id: model,
        base_url: baseUrl,
        api_key_ref: 'sk-spec',
        is_active: true,
      },
    };
  }

  function client(row: unknown, http: jest.Mock, trace?: unknown) {
    const prisma = {
      ai_engine_applications: { findUnique: jest.fn().mockResolvedValue(row) },
    };
    return {
      prisma,
      client: new ClassifierClientService(prisma as any, trace as any, http as any),
    };
  }

  const reply = (content: string) => ({
    status: 200,
    json: async () => ({
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 3, total_tokens: 43 },
    }),
  });

  const fixtureRows = [
    ['Juan Pérez', 'juan@x.co', '3001234567', '900123456-7'],
    ['Ana Gómez', 'ana@y.co', '3109876543', '800765432-1'],
  ];
  const payload = () =>
    buildClassifierPayload({
      table_id: 'hoja1',
      table: table([['Cliente', 'Correo', 'Teléfono', 'NIT'], ...fixtureRows]),
      questions: [{ id: 'target', kind: 'target', options: ['customers', 'suppliers'] }],
    });

  it('OpenRouter → el cuerpo lleva provider.data_collection = deny y la carga enmascarada', async () => {
    const http = jest.fn().mockResolvedValue(reply('{"target":"customers"}'));
    const { client: k } = client(appRow('openrouter'), http);
    const p = payload();
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, p, {
      label: 'import_target',
      questions: QUESTIONS,
    });
    expect(res.answers.target.value).toBe('customers');
    expect(res.retention).toBe('requested');
    expect(http).toHaveBeenCalledTimes(1);
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(CHAT_COMPLETIONS_ENDPOINT);
    const body = JSON.parse(init.body);
    expect(body.provider).toEqual({ data_collection: 'deny' });
    expect(body.messages[1].content).toBe(serializeClassifierPayload(p));
    for (const value of fixtureRows.flat()) expect(init.body).not.toContain(value);
  });

  it('Decisions API en OpenRouter también pide no retención', async () => {
    const http = jest.fn().mockResolvedValue({
      status: 200,
      json: async () => ({ answers: { target: { type: 'choice', choice: 'customers', confidence: 0.9 } } }),
    });
    const { client: k } = client(appRow('openrouter', 'typesafe/classifier-1'), http);
    await k.askPayload(IMPORT_CLASSIFIER_PROFILE, payload(), {
      label: 'import_target',
      questions: QUESTIONS,
    });
    const [url, init] = http.mock.calls[0];
    expect(url).toBe(DECISIONS_ENDPOINT);
    expect(JSON.parse(init.body).provider).toEqual({ data_collection: 'deny' });
  });

  it('la etiqueta del proveedor no decide: si el destino es openrouter.ai se pide no retención', async () => {
    const http = jest.fn().mockResolvedValue(reply('{"target":"customers"}'));
    const { client: k } = client(appRow('openai'), http);
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, payload(), {
      label: 'import_target',
      questions: QUESTIONS,
    });
    expect(http.mock.calls[0][0]).toBe(CHAT_COMPLETIONS_ENDPOINT);
    expect(JSON.parse(http.mock.calls[0][1].body).provider).toEqual({ data_collection: 'deny' });
    expect(res.retention).toBe('requested');
  });

  it('OpenRouter sin endpoint para la política (404) → la misma carga enmascarada se repite sin provider', async () => {
    const http = jest
      .fn()
      .mockResolvedValueOnce({
        status: 404,
        json: async () => ({
          error: { code: 404, message: 'No endpoints found matching your data policy (Zero data retention)' },
        }),
      })
      .mockResolvedValueOnce(reply('{"target":"suppliers"}'));
    const { client: k } = client(appRow('openrouter'), http);
    const p = payload();
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, p, {
      label: 'import_target',
      questions: QUESTIONS,
    });
    expect(http).toHaveBeenCalledTimes(2);
    expect(JSON.parse(http.mock.calls[0][1].body).provider).toEqual({ data_collection: 'deny' });
    const second = JSON.parse(http.mock.calls[1][1].body);
    expect(second).not.toHaveProperty('provider');
    expect(second.messages[1].content).toBe(serializeClassifierPayload(p));
    expect(res.answers.target.value).toBe('suppliers');
    expect(res.reason).toBeUndefined();
    expect(res.retention).toBe('not_supported');
  });

  it('un 404 por otra causa (modelo inexistente) no repite la llamada ni culpa a la política', async () => {
    const http = jest.fn().mockResolvedValue({
      status: 404,
      json: async () => ({ error: { code: 404, message: 'No endpoints found for openai/gpt-x.' } }),
    });
    const { client: k } = client(appRow('openrouter'), http);
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, payload(), {
      label: 'import_target',
      questions: QUESTIONS,
    });
    expect(http).toHaveBeenCalledTimes(1);
    expect(res.reason).toBe('http_error');
    expect(res.retention).toBe('requested');
  });

  it('proveedor sin el parámetro (host distinto de OpenRouter) → K se llama igual, con la carga enmascarada y sin provider', async () => {
    // Today only openrouter.ai is admitted; widening the allow-list to a
    // provider without the parameter must keep K working (best effort).
    const hosts = CLASSIFIER_ALLOWED_HOSTS as string[];
    hosts.push('llm.example.com');
    try {
      const http = jest.fn().mockResolvedValue(reply('{"target":"suppliers"}'));
      const { client: k } = client(
        appRow('custom', 'openai/gpt-4o-mini', 'https://llm.example.com'),
        http,
      );
      const p = payload();
      const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, p, {
        label: 'import_target',
        questions: QUESTIONS,
      });
      expect(http.mock.calls[0][0]).toBe('https://llm.example.com/api/v1/chat/completions');
      expect(res.answers.target.value).toBe('suppliers');
      expect(res.reason).toBeUndefined();
      expect(res.retention).toBe('not_supported');
      const body = JSON.parse(http.mock.calls[0][1].body);
      expect(body).not.toHaveProperty('provider');
      expect(body.messages[1].content).toBe(serializeClassifierPayload(p));
    } finally {
      hosts.pop();
    }
  });

  it('una carga útil que no salió del constructor no se envía (invalid_request, 0 llamadas)', async () => {
    const http = jest.fn();
    const { client: k } = client(appRow('openrouter'), http);
    const forged = {
      table_id: 't',
      headers: ['Cliente'],
      sample: [['Juan Pérez']],
      masked_columns: [],
      questions: [],
    } as ClassifierPayload;
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, forged as any, {
      label: 'import_target',
      questions: QUESTIONS,
    });
    expect(res.reason).toBe('invalid_request');
    expect(http).not.toHaveBeenCalled();
  });

  it('instrucciones o criterios con valores de la hoja no salen (invalid_request, 0 llamadas)', async () => {
    const http = jest.fn();
    const { client: k } = client(appRow('openrouter'), http);
    const raw = [
      { instructions: '¿A qué campo va la columna "Saldo Juan Pérez"?', criteria: QUESTIONS.target.criteria },
      { instructions: QUESTIONS.target.instructions, criteria: { customers: 'Ventas juan@x.co' } },
    ];
    for (const target of raw) {
      const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, payload(), {
        label: 'import_target',
        questions: { target },
      });
      expect(res.reason).toBe('invalid_request');
    }
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, payload(), {
      label: 'import_target',
      instructions: 'Hoja de 3001234567',
      questions: QUESTIONS,
    });
    expect(res.reason).toBe('invalid_request');
    expect(http).not.toHaveBeenCalled();
  });

  it('un id de pregunta con valores de la hoja no sale dentro de la carga (invalid_request, 0 llamadas)', async () => {
    const http = jest.fn();
    const { client: k } = client(appRow('openrouter'), http);
    const p = buildClassifierPayload({
      table_id: 'hoja1',
      table: table([['Cliente', 'Correo', 'Teléfono', 'NIT'], ...fixtureRows]),
      questions: [{ id: 'saldo juan@x.co', kind: 'target', options: ['customers', 'suppliers'] }],
    });
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, p, {
      label: 'import_target',
      questions: QUESTIONS,
    });
    expect(res.reason).toBe('invalid_request');
    expect(http).not.toHaveBeenCalled();
  });

  it('ask con un perfil import_* se rechaza sin I/O: el texto libre nunca llega a K', async () => {
    const http = jest.fn();
    const { client: k, prisma } = client(appRow('openrouter'), http);
    const res = await k.ask(IMPORT_CLASSIFIER_PROFILE, {
      label: 'import_target',
      state: 'Juan Pérez juan@x.co 3001234567',
      questions: QUESTIONS,
    });
    expect(res.reason).toBe('invalid_request');
    expect(http).not.toHaveBeenCalled();
    expect(prisma.ai_engine_applications.findUnique).not.toHaveBeenCalled();
  });

  it('el ask genérico (Vex) no cambia: sin provider en el cuerpo', async () => {
    const http = jest.fn().mockResolvedValue(reply('{"target":"customers"}'));
    const { client: k } = client({ ...appRow('openrouter'), key: 'vex_classifier' }, http);
    const vexLike = { ...IMPORT_CLASSIFIER_PROFILE, appKey: 'vex_classifier' };
    const res = await k.ask(vexLike, {
      label: 'x',
      state: 'estado',
      instructions: 'i',
      questions: QUESTIONS,
    });
    expect(JSON.parse(http.mock.calls[0][1].body)).not.toHaveProperty('provider');
    expect(res).not.toHaveProperty('retention');
  });

  it('tras un JSON inválido del modelo, ni la traza, ni el log, ni la base guardan valores de la fixture', async () => {
    // The model echoes raw values in an invalid answer, twice (repair turn).
    const http = jest
      .fn()
      .mockResolvedValue(reply('No sé: Juan Pérez juan@x.co 3001234567 900123456-7'));
    const spans: unknown[] = [];
    const trace = {
      startSpan: jest.fn((...args: unknown[]) => {
        spans.push(args);
        return { id: 's' };
      }),
      endSpan: jest.fn((...args: unknown[]) => spans.push(args)),
    };
    const { client: k, prisma } = client(appRow('openrouter'), http, trace);
    const logger = (k as any).logger;
    const logSpies = (['debug', 'log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(logger, level).mockImplementation(() => undefined),
    );
    const res = await k.askPayload(IMPORT_CLASSIFIER_PROFILE, payload(), {
      label: 'import_target',
      questions: QUESTIONS,
    });
    expect(res.reason).toBe('invalid_response');
    expect(http).toHaveBeenCalledTimes(2);
    const observed = JSON.stringify([spans, logSpies.map((spy) => spy.mock.calls), res]);
    for (const value of fixtureRows.flat()) expect(observed).not.toContain(value);
    // K never writes ai_engine_logs: the only table it touches is the app row.
    expect(Object.keys(prisma)).toEqual(['ai_engine_applications']);
    expect(prisma.ai_engine_applications.findUnique).toHaveBeenCalledTimes(1);
    // What went out (both turns) never carried a fixture value from Vendix:
    // the repair turn only echoes the model's own answer.
    const firstBody = http.mock.calls[0][1].body as string;
    for (const value of fixtureRows.flat()) expect(firstBody).not.toContain(value);
  });
});
