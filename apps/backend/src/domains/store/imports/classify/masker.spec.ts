import { AIEngineService } from '../../../../ai-engine/ai-engine.service';
import type {
  NormalizedColumn,
  NormalizedRow,
} from '../normalize/normalize.types';
import {
  CLASSIFIER_CELL_MAX_CHARS,
  ValueMasker,
  maskClassifierCell,
  maskClassifierText,
  maskTableForReader,
  splitFreeTextSegments,
} from './masker';

/**
 * D8 · §3.4 rules 4 and 6: masking by value. Two marker families that never
 * mix: K (irreversible, `[NIT-<n>]`, `[NUM-<n>]`, `[EMAIL]`, `[TELEFONO]`,
 * `[NOMBRE]`) and L (reversible per batch, `[DOC#i]`, `[NUM#i]`,
 * `[EMAIL#i]`, `[TEL#i]`, `[NOM#i]`).
 */

/** Every digit of the output belongs to a `[NIT-<n>]` / `[NUM-<n>]` count. */
function digitsOutsideCounts(text: string): string {
  return text.replace(/\[(?:NIT|NUM)-\d+\]/g, '').replace(/\D/g, '');
}

describe('maskClassifierCell (K family)', () => {
  it('NIT con DV → [NIT-10]: n es la cantidad de dígitos, ningún dígito del valor', () => {
    const out = maskClassifierCell('900123456-7', 'text');
    expect(out).toBe('[NIT-10]');
    expect(digitsOutsideCounts(out)).toBe('');
  });

  it('serie de 6 a 15 dígitos → [NUM-<n>] por defecto, [NIT-<n>] solo con tipo document', () => {
    expect(maskClassifierCell('12345678', 'sku')).toBe('[NUM-8]');
    expect(maskClassifierCell('12345678', 'text')).toBe('[NUM-8]');
    expect(maskClassifierCell('12345678', null)).toBe('[NUM-8]');
    expect(maskClassifierCell('1.032.456.789', 'document')).toBe('[NIT-10]');
    expect(maskClassifierCell('123456789012345', 'barcode')).toBe('[NUM-15]');
    for (const out of [
      maskClassifierCell('12345678', 'sku'),
      maskClassifierCell('1.032.456.789', 'document'),
    ]) {
      expect(out).not.toMatch(/1234|0324|4567/);
      expect(digitsOutsideCounts(out)).toBe('');
    }
  });

  it('prefijo NIT / CC explícito → [NIT-<n>] aunque la columna no sea document', () => {
    expect(maskClassifierCell('NIT 900.123.456-7', 'text')).toBe('NIT [NIT-10]');
    expect(maskClassifierCell('CC 1032456789', 'text')).toBe('CC [NIT-10]');
  });

  it('correo y teléfono, enteros o dentro del texto', () => {
    expect(maskClassifierCell('juan.perez@correo.co', 'text')).toBe('[EMAIL]');
    expect(maskClassifierCell('3001234567', 'text')).toBe('[TELEFONO]');
    expect(maskClassifierCell('+57 300 123 4567', 'text')).toBe('[TELEFONO]');
    expect(maskClassifierCell('601 7654321', 'text')).toBe('[TELEFONO]');
    expect(maskClassifierCell('Ventas juan@x.co', 'text')).toBe('Ventas [EMAIL]');
  });

  it('cifras de dinero, cantidades, fechas y códigos cortos no se tocan', () => {
    expect(maskClassifierCell('1.250.000', 'money')).toBe('1.250.000');
    expect(maskClassifierCell('1250000', 'quantity')).toBe('1250000');
    expect(maskClassifierCell('2026-01-15', 'date')).toBe('2026-01-15');
    expect(maskClassifierCell('Total $1.250.000', 'text')).toBe('Total $1.250.000');
    expect(maskClassifierCell('Arroz Diana 500 g', 'product_name')).toBe(
      'Arroz Diana 500 g',
    );
    expect(maskClassifierCell('REF-12345', 'sku')).toBe('REF-12345');
  });

  it('nombres con plegado de mayúsculas y tildes: «JOSÉ / jose / José», «MARÍA LÓPEZ», «maria lopez», «Andrés»', () => {
    for (const value of ['JOSÉ', 'jose', 'José', 'MARÍA LÓPEZ', 'maria lopez', 'Andrés']) {
      expect(maskClassifierCell(value, 'text')).toBe('[NOMBRE]');
    }
  });

  it('nombre de una palabra → [NOMBRE] salvo en columnas de producto, categoría, marca, color o talla', () => {
    expect(maskClassifierCell('Carlos', 'person_name')).toBe('[NOMBRE]');
    expect(maskClassifierCell('Carlos', 'text')).toBe('[NOMBRE]');
    expect(maskClassifierCell('Rosa', 'color')).toBe('Rosa');
    expect(maskClassifierCell('Diana', 'brand')).toBe('Diana');
    expect(maskClassifierCell('Rosa', 'text')).toBe('[NOMBRE]');
  });

  it('razones sociales se conservan; un nombre de persona dentro de texto se enmascara', () => {
    expect(maskClassifierCell('Distribuidora El Sol SAS', 'company_name')).toBe(
      'Distribuidora El Sol SAS',
    );
    expect(maskClassifierCell('Pedido de Juan Pérez 3001234567', 'text')).toBe(
      'Pedido de [NOMBRE] [TELEFONO]',
    );
    expect(maskClassifierCell('Camiseta Blanca', 'product_name')).toBe('Camiseta Blanca');
  });

  it('nunca produce «#» (familia K sin número de orden)', () => {
    expect(maskClassifierCell('Calle 10 # 20-30', 'text')).not.toContain('#');
    expect(maskClassifierCell('Factura #123456', 'text')).not.toContain('#');
  });

  it('recorta a 80 caracteres sin dejar marcadores partidos', () => {
    const long = `${'x'.repeat(76)} juan@correo.co resto`;
    const out = maskClassifierCell(long, 'text');
    expect(out.length).toBeLessThanOrEqual(CLASSIFIER_CELL_MAX_CHARS);
    expect(out).not.toContain('juan');
    expect(out).not.toMatch(/\[[A-Z-]*$/);
  });

  it('es idempotente: enmascarar lo enmascarado no lo cambia', () => {
    const once = maskClassifierCell('Juan Pérez NIT 900123456-7 juan@x.co', 'text');
    expect(maskClassifierCell(once, 'text')).toBe(once);
  });
});

describe('maskClassifierText (texto libre, nombres de archivo)', () => {
  it('«Clientes Juan Pérez 1032456789.xlsx» → «Clientes [NOMBRE] [NUM-10].xlsx»', () => {
    expect(maskClassifierText('Clientes Juan Pérez 1032456789.xlsx')).toBe(
      'Clientes [NOMBRE] [NUM-10].xlsx',
    );
  });

  it('«Cliente: Juan Pérez, NIT 900123456-7» enmascara el nombre y el NIT', () => {
    expect(maskClassifierText('Cliente: Juan Pérez, NIT 900123456-7')).toBe(
      'Cliente: [NOMBRE], NIT [NIT-10]',
    );
  });

  it('fixture «Arroz Diana 500 g, Juan Pérez»: se enmascara solo el segmento con nombre de persona', () => {
    expect(maskClassifierText('Arroz Diana 500 g, Juan Pérez')).toBe(
      'Arroz Diana 500 g, [NOMBRE]',
    );
  });
});

describe('splitFreeTextSegments', () => {
  it('parte por línea, «,», «;», «|», tabulador y 2 o más espacios, y se reconstruye igual', () => {
    const text = 'a, b;c|d\te  f\ng';
    const parts = splitFreeTextSegments(text);
    expect(parts.filter((p) => !p.separator).map((p) => p.text)).toEqual([
      'a',
      ' b',
      'c',
      'd',
      'e',
      'f',
      'g',
    ]);
    expect(parts.map((p) => p.text).join('')).toBe(text);
  });
});

describe('ValueMasker (L family, reversible por lote)', () => {
  it('mismo valor → mismo marcador; numeración por lote y restauración exacta', () => {
    const masker = new ValueMasker();
    const a = masker.maskText('Juan Pérez, juan@x.co, 3001234567');
    const b = masker.maskText('Pago de Juan Pérez con juan@x.co');
    expect(a).toBe('[NOM#1], [EMAIL#2], [TEL#3]');
    expect(b).toBe('Pago de [NOM#1] con [EMAIL#2]');
    expect(masker.restore(a)).toEqual({
      value: 'Juan Pérez, juan@x.co, 3001234567',
      unresolved: false,
    });
    expect(masker.restore(b).value).toBe('Pago de Juan Pérez con juan@x.co');

    const next = new ValueMasker();
    expect(next.maskText('ana@y.co')).toBe('[EMAIL#1]');
  });

  it('documentos y series: [DOC#i] y [NUM#i]', () => {
    const masker = new ValueMasker();
    expect(masker.maskText('NIT 900123456-7 y SKU 12345678')).toBe(
      'NIT [DOC#1] y SKU [NUM#2]',
    );
    expect(masker.maskCell('1032456789', 'document')).toBe('[DOC#3]');
  });

  it('celda «Pedido de Juan Pérez 3001234567» de una columna enviada a L sale enmascarada y se restaura', () => {
    const masker = new ValueMasker();
    const original = 'Pedido de Juan Pérez 3001234567';
    const masked = masker.maskCell(original, 'text');
    expect(masked).toBe('Pedido de [NOM#1] [TEL#2]');
    expect(masked).not.toContain('Juan');
    expect(masked).not.toContain('3001234567');
    expect(masker.restore(masked)).toEqual({ value: original, unresolved: false });
  });

  it('un marcador inventado o deformado queda como celda dudosa', () => {
    const masker = new ValueMasker();
    masker.maskText('Juan Pérez');
    expect(masker.restore('[NOM#9]').unresolved).toBe(true);
    expect(masker.restore('[NOM#1').unresolved).toBe(true);
    expect(masker.restore('NOM#1').unresolved).toBe(true);
    expect(masker.restore('[NOM#1]')).toEqual({ value: 'Juan Pérez', unresolved: false });
  });

  it('el diccionario no se serializa ni sale por JSON', () => {
    const masker = new ValueMasker();
    masker.maskText('Juan Pérez juan@x.co');
    const json = JSON.stringify({ masker });
    expect(json).not.toContain('Juan');
    expect(json).not.toContain('juan@x.co');
    expect(Object.keys(masker)).toEqual([]);
  });

  it('reset reinicia la numeración y olvida los valores (nuevo lote)', () => {
    const masker = new ValueMasker();
    masker.maskText('ana@y.co');
    masker.reset();
    expect(masker.restore('[EMAIL#1]').unresolved).toBe(true);
    expect(masker.maskText('otro@y.co')).toBe('[EMAIL#1]');
  });
});

describe('maskTableForReader (regla 5: columnas personales fuera del LLM tabular)', () => {
  const column = (
    index: number,
    header: string,
    semantic: NormalizedColumn['semantic'],
    personal = false,
  ): NormalizedColumn => ({
    index,
    source_index: index,
    header,
    header_key: header.toLowerCase(),
    semantic,
    personal,
    confidence: 1,
  });
  const row = (n: number, cells: string[]): NormalizedRow => ({
    row_number: n,
    cells: cells.map((raw) => ({ raw, value: raw })),
  });

  it('las columnas personales no viajan y las de texto pasan por la regla 4 con marcadores reversibles', () => {
    const masker = new ValueMasker();
    const out = maskTableForReader(
      [
        column(0, 'Cliente', 'person_name', true),
        column(1, 'Correo', 'email', true),
        column(2, 'Descripción', 'text'),
        column(3, 'Valor', 'money'),
      ],
      [
        row(2, ['Juan Pérez', 'juan@x.co', 'Pedido de Juan Pérez 3001234567', '1250000']),
        row(3, ['Ana Gómez', 'ana@y.co', 'Entrega lunes', '90000']),
      ],
      masker,
    );
    expect(out.columns).toEqual([2, 3]);
    expect(out.headers).toEqual(['Descripción', 'Valor']);
    expect(out.rows).toEqual([
      ['Pedido de [NOM#1] [TEL#2]', '1250000'],
      ['Entrega lunes', '90000'],
    ]);
    const serialized = JSON.stringify(out);
    for (const value of ['Juan', 'Pérez', 'juan@x.co', 'ana@y.co', 'Ana Gómez', '3001234567'])
      expect(serialized).not.toContain(value);
    expect(masker.restore(out.rows[0][0]).value).toBe('Pedido de Juan Pérez 3001234567');
  });
});

/**
 * §3.4 rule 13 · L half (the K half is in payload-builder.spec): after an L
 * call of an importer app with the masked fixture and a JSON answer that
 * fails validation quoting cell values, no column of the ai_engine_logs row
 * carries a value of the fixture.
 */
describe('L sin valores en ai_engine_logs (regla 13)', () => {
  const FIXTURE = ['Juan Pérez', 'juan@x.co', '3001234567', '900123456-7'];

  it('input_preview, validation_error y error_message sin valores de la fixture', async () => {
    const logging = {
      calculateCost: jest.fn().mockReturnValue(0),
      logRequest: jest.fn().mockResolvedValue(undefined),
    };
    const prisma = {
      ai_engine_applications: {
        findUnique: jest.fn().mockResolvedValue({
          key: 'import_document_extract',
          is_active: true,
          config_id: 5,
          model_type: 'text',
          system_prompt: 'sys',
          prompt_template: null,
          ai_feature_category: null,
          temperature: null,
          max_tokens: 4000,
        }),
      },
    };
    const service = new AIEngineService(
      prisma as any,
      { get: jest.fn() } as any,
      { on: jest.fn() } as any,
      logging as any,
      { emit: jest.fn() } as any,
      { canUseAIFeature: jest.fn().mockResolvedValue({ allowed: true }) } as any,
      { isEnforce: jest.fn().mockReturnValue(false) } as any,
    );
    jest.spyOn(service as any, 'runSubscriptionGate').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'checkRateLimit').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'consumeSubscriptionQuota').mockResolvedValue(undefined);
    // The model answers with the raw values (it should not know them, but a
    // failing answer is exactly the case the rule guards).
    const echo = '{"tables":[{"rows":[["Juan Pérez","juan@x.co",3001234567]]}]}';
    const chat = jest.fn().mockResolvedValue({
      success: true,
      content: echo,
      finish_reason: 'stop',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    (service as any).providers.set(5, { chat });

    const masker = new ValueMasker();
    const text = masker.maskText(FIXTURE.join(', '));
    for (const value of FIXTURE) expect(text).not.toContain(value);

    await service.run(
      'import_document_extract',
      undefined,
      [{ role: 'user', content: text }],
      {
        quotaKey: 'import-run-x:l:1',
        logContext: {
          attempt: 1,
          validate: () =>
            `invalid_type at $.tables[0].rows[0][2]: expected string, received 3001234567 ("Juan Pérez", juan@x.co)`,
        },
      },
    );

    expect(chat).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(chat.mock.calls[0]);
    for (const value of FIXTURE) expect(sent).not.toContain(value);
    expect(logging.logRequest).toHaveBeenCalledTimes(1);
    const row = logging.logRequest.mock.calls[0][0];
    expect(row.input_preview).toBeUndefined();
    expect(row.validation_error).toBe('invalid_type at $.tables[0].rows[0][2]');
    const logged = JSON.stringify(row);
    for (const value of FIXTURE) expect(logged).not.toContain(value);
  });

  it('una respuesta con error del proveedor deja solo un código en error_message', async () => {
    const logging = {
      calculateCost: jest.fn().mockReturnValue(0),
      logRequest: jest.fn().mockResolvedValue(undefined),
    };
    const prisma = {
      ai_engine_applications: {
        findUnique: jest.fn().mockResolvedValue({
          key: 'import_document_extract',
          is_active: true,
          config_id: 5,
          model_type: 'text',
          system_prompt: 'sys',
          prompt_template: null,
          ai_feature_category: null,
          temperature: null,
          max_tokens: 4000,
          retry_config: { max_retries: 0 },
        }),
      },
    };
    const service = new AIEngineService(
      prisma as any,
      { get: jest.fn() } as any,
      { on: jest.fn() } as any,
      logging as any,
      { emit: jest.fn() } as any,
      { canUseAIFeature: jest.fn().mockResolvedValue({ allowed: true }) } as any,
      { isEnforce: jest.fn().mockReturnValue(false) } as any,
    );
    jest.spyOn(service as any, 'runSubscriptionGate').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'checkRateLimit').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'consumeSubscriptionQuota').mockResolvedValue(undefined);
    const chat = jest.fn().mockResolvedValue({
      success: false,
      error: 'Invalid JSON near "Juan Pérez" juan@x.co 3001234567',
    });
    (service as any).providers.set(5, { chat });

    await service.run('import_document_extract', undefined, [
      { role: 'user', content: new ValueMasker().maskText(FIXTURE.join(', ')) },
    ]);

    const row = logging.logRequest.mock.calls[0][0];
    expect(row.status).toBe('error');
    expect(row.error_message).toMatch(/^[a-z][a-z0-9_]*$/i);
    const logged = JSON.stringify(row);
    for (const value of FIXTURE) expect(logged).not.toContain(value);
  });
});
