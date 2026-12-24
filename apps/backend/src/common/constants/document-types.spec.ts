import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateCustomerDto } from '../../domains/store/customers/dto/create-customer.dto';
import { resolveIdentificationType } from '../../domains/store/invoicing/validators/customer-fiscal-identity.validator';
import { DOCUMENT_TYPE_CODES, DOCUMENT_TYPE_RULES } from './document-types';

interface FrontendOption {
  code: string;
  regex: RegExp;
  maxLength: number;
  format?: string;
}

/** Carga el catálogo REAL del frontend (archivo sin imports ni Angular). */
function loadFrontendCatalog(): FrontendOption[] {
  const source = readFileSync(
    join(
      __dirname,
      '../../../../..',
      'apps/frontend/src/app/shared/constants/document-types.ts',
    ),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  });
  const exported: { DOCUMENT_TYPES?: FrontendOption[] } = {};
  new Function('exports', outputText)(exported);
  return exported.DOCUMENT_TYPES ?? [];
}

describe('document-types — una sola regla por tipo (QUI-1268)', () => {
  it('el frontend y el backend declaran la misma regla para cada tipo', () => {
    const shape = (rule: Omit<FrontendOption, 'code'>) => ({
      regex: String(rule.regex),
      maxLength: rule.maxLength,
      format: rule.format,
    });
    const frontend = Object.fromEntries(
      loadFrontendCatalog().map((option) => [option.code, shape(option)]),
    );
    const backend = Object.fromEntries(
      DOCUMENT_TYPE_CODES.map((code) => [
        code,
        shape(DOCUMENT_TYPE_RULES[code]),
      ]),
    );
    expect(frontend).toEqual(backend);
  });

  it('la validación para facturar usa el mismo rango de PPT', () => {
    const fiscal = resolveIdentificationType('PPT')!;
    const { regex, maxLength } = DOCUMENT_TYPE_RULES.PPT;

    expect(fiscal.numeric).toBe(true);
    expect(fiscal.max_length).toBe(maxLength);
    for (let length = 0; length <= 20; length++) {
      expect({ length, accepted: regex.test('4'.repeat(length)) }).toEqual({
        length,
        accepted: length >= fiscal.min_length && length <= fiscal.max_length,
      });
    }
  });

  it('PPT acepta de 1 a 8 dígitos (Resolución 572 de 2022) y PEP no cambia', () => {
    expect(String(DOCUMENT_TYPE_RULES.PPT.regex)).toBe('/^\\d{1,8}$/');
    expect(String(DOCUMENT_TYPE_RULES.PEP.regex)).toBe('/^\\d{9,15}$/');
    expect(DOCUMENT_TYPE_RULES.PEP.maxLength).toBe(15);
  });
});

describe('CreateCustomerDto — número de PPT (QUI-1268)', () => {
  const documentErrors = async (
    document_number: string,
    document_type = 'PPT',
  ) => {
    const errors = await validate(
      plainToInstance(CreateCustomerDto, { document_type, document_number }),
    );
    return errors
      .filter((error) => error.property === 'document_number')
      .flatMap((error) => Object.values(error.constraints ?? {}));
  };

  it.each(['482913', '4829137', '48291375'])('acepta %s', async (number) => {
    expect(await documentErrors(number)).toEqual([]);
  });

  it.each(['48A9137', '482913756'])(
    'rechaza %s y explica el formato esperado',
    async (number) => {
      expect(await documentErrors(number)).toEqual([
        'document_number no cumple el formato de Permiso por Protección Temporal: solo números, de 1 a 8 dígitos',
      ]);
    },
  );

  it('los demás tipos conservan su mensaje', async () => {
    expect(await documentErrors('12', 'CC')).toEqual([
      'document_number no cumple el formato de Cédula de Ciudadanía',
    ]);
  });
});
