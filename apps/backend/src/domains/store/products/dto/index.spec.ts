import { ValidationPipe } from '@nestjs/common';
import { ProductQueryDto } from './index';

/**
 * QUI-729 (D.1) — coerción de `ProductQueryDto.is_ingredient`.
 *
 * El test corre CONTRA EL PIPE REAL, no contra el DTO aislado. Un
 * `plainToInstance(ProductQueryDto, { is_ingredient: 'false' })` sin
 * `enableImplicitConversion` devuelve `false` y pasa en verde AUNQUE el
 * `@Transform` esté roto: es el falso positivo que este spec existe para
 * impedir.
 *
 * El `ValidationPipe` de `main.ts` (`main.ts:203-209`) usa
 * `transformOptions: { enableImplicitConversion: true }`. Con esa flag,
 * class-transformer coacciona `is_ingredient` a boolean ANTES del
 * `@Transform`, de modo que un `@Transform(({ value }) => value === 'true')`
 * recibe `true`/`false` ya convertidos y `?is_ingredient=false` —que debería
 * filtrar a favor de los productos— devuelve insumos. La única forma de
 * capturarlo es construir el pipe con las MISMAS opciones y pasar la cadena
 * cruda `'false'`.
 */
describe('ProductQueryDto.is_ingredient (ValidationPipe real)', () => {
  // Réplica exacta de las opciones del pipe global de main.ts.
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: {
      enableImplicitConversion: true,
    },
  });

  const transform = (payload: Record<string, unknown>) =>
    pipe.transform(payload, { type: 'query', metatype: ProductQueryDto });

  it("coacciona la cadena 'false' a boolean false (el bug que D.1 cierra)", async () => {
    const result = await transform({ is_ingredient: 'false' });
    // Con el @Transform roto (leyendo `value` ya coaccionado), este valor
    // sería `true` porque Boolean('false') === true. Test debe fallar así.
    expect(result.is_ingredient).toBe(false);
  });

  it("coacciona la cadena 'true' a boolean true", async () => {
    const result = await transform({ is_ingredient: 'true' });
    expect(result.is_ingredient).toBe(true);
  });

  it('omite is_ingredient cuando el parámetro no viene (tercer estado "Todos")', async () => {
    const result = await transform({});
    expect(result.is_ingredient).toBeUndefined();
  });

  it('trata la cadena vacía como ausencia (no como false explícito)', async () => {
    const result = await transform({ is_ingredient: '' });
    expect(result.is_ingredient).toBeUndefined();
  });

  it('conserva un booleano real del cuerpo JSON', async () => {
    const result = await transform({ is_ingredient: true });
    expect(result.is_ingredient).toBe(true);
  });

  it('deja intactos los defaults del resto del catálogo (page/limit)', async () => {
    const result = await transform({});
    expect(result.page).toBe(1);
    expect(result.limit).toBe(10);
  });
});

describe('ProductQueryDto.is_lodging (ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const transform = (payload: Record<string, unknown>) =>
    pipe.transform(payload, { type: 'query', metatype: ProductQueryDto });

  it.each([
    ['false', false],
    ['true', true],
    ['', undefined],
  ])("coacciona '%s' a %p", async (raw, expected) => {
    const result = await transform({ is_lodging: raw });
    expect(result.is_lodging).toBe(expected);
  });

  it('ausente queda undefined (sin filtro)', async () => {
    const result = await transform({});
    expect(result.is_lodging).toBeUndefined();
  });
});

describe('ProductQueryDto.without_category / without_brand (ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const transform = (payload: Record<string, unknown>) =>
    pipe.transform(payload, { type: 'query', metatype: ProductQueryDto });

  it("coacciona 'true' a true", async () => {
    const r = await transform({ without_category: 'true', without_brand: 'true' });
    expect(r.without_category).toBe(true);
    expect(r.without_brand).toBe(true);
  });

  it("coacciona 'false' a false (no activa el filtro)", async () => {
    const r = await transform({ without_category: 'false', without_brand: 'false' });
    expect(r.without_category).toBe(false);
    expect(r.without_brand).toBe(false);
  });

  it('ausente o vacío queda undefined', async () => {
    const r = await transform({ without_brand: '' });
    expect(r.without_category).toBeUndefined();
    expect(r.without_brand).toBeUndefined();
  });

  it('rechaza valores no booleanos', async () => {
    await expect(transform({ without_category: 'quizas' })).rejects.toBeDefined();
  });

  it('category_ids acepta coma o repetido, vacío no filtra y lo inválido se rechaza (QUI-1364)', async () => {
    expect((await transform({ category_ids: '3,7' })).category_ids).toEqual([3, 7]);
    expect((await transform({ category_ids: ['3', '7'] })).category_ids).toEqual([3, 7]);
    expect((await transform({ category_ids: '' })).category_ids).toBeUndefined();
    for (const bad of ['abc', '0', '3,-1', '1.5']) {
      await expect(transform({ category_ids: bad })).rejects.toBeDefined();
    }
  });
});

/**
 * QUI-742 — los 8 filtros booleanos de `GET /store/products` (y `/ids`).
 *
 * Con `@Type(() => Boolean)` + `enableImplicitConversion`, `?campo=false`
 * llegaba como `true` (`Boolean('false') === true`): el filtro se invertía.
 * Mismo pipe real que arriba; nunca `plainToInstance` aislado (da verde con
 * el código roto).
 */
describe('ProductQueryDto — filtros booleanos de query (QUI-742, ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const transform = (payload: Record<string, unknown>) =>
    pipe.transform(payload, { type: 'query', metatype: ProductQueryDto });

  // [campo, valor cuando el parámetro se omite (default del DTO)]
  const fields: Array<[keyof ProductQueryDto, boolean | undefined]> = [
    ['include_inactive', false],
    ['include_stock', true],
    ['include_variants', false],
    ['pos_optimized', false],
    ['track_inventory', undefined],
    ['requires_booking', undefined],
    ['is_sellable', undefined],
    ['is_batch_produced', undefined],
  ];

  describe.each(fields)('%s', (field, omittedValue) => {
    it("'false' llega como false (antes llegaba invertido)", async () => {
      const result = await transform({ [field]: 'false' });
      expect(result[field]).toBe(false);
    });

    it("'true' llega como true", async () => {
      const result = await transform({ [field]: 'true' });
      expect(result[field]).toBe(true);
    });

    it(`omitido usa su default (${String(omittedValue)})`, async () => {
      const result = await transform({});
      expect(result[field]).toBe(omittedValue);
    });

    it('rechaza un valor que no es true/false', async () => {
      await expect(transform({ [field]: 'quizas' })).rejects.toMatchObject({
        status: 400,
      });
    });
  });
});

/** e2-11 — «Ver productos importados» manda `?import_run=` a la lista. */
describe('ProductQueryDto.import_run (ValidationPipe real)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const transform = (payload: Record<string, unknown>) =>
    pipe.transform(payload, { type: 'query', metatype: ProductQueryDto });

  it('acepta el id público de una importación y rechaza lo que no lo es', async () => {
    const import_run = '3f0c2b54-8a51-4c0e-9d7e-5a1b0c9d2e11';
    expect((await transform({ import_run })).import_run).toBe(import_run);
    expect((await transform({})).import_run).toBeUndefined();
    await expect(transform({ import_run: '12' })).rejects.toMatchObject({ status: 400 });
  });
});
