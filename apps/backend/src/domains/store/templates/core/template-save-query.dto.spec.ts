import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { TemplateSaveQueryDto, templateSaveOptions } from './template-save-query.dto';

const errorsOf = (query: Record<string, unknown>) =>
  validateSync(plainToInstance(TemplateSaveQueryDto, query)).map((error) => error.property);

describe('TemplateSaveQueryDto (QUI-1199 D14)', () => {
  it('acepta guardar sin origen o con version_source=vex', () => {
    expect(errorsOf({})).toEqual([]);
    expect(errorsOf({ version_source: 'vex' })).toEqual([]);
  });

  it('rechaza cualquier otro origen (el cliente no puede firmar restauraciones ni fábrica)', () => {
    for (const source of ['manual', 'factory', 'restore', 'original', 'VEX', '']) {
      expect(errorsOf({ version_source: source })).toEqual(['version_source']);
    }
  });

  it('vex se guarda como versión «Propuesta de Vex»; sin origen no cambia nada', () => {
    expect(templateSaveOptions({ version_source: 'vex' })).toEqual({ source: 'vex', label: 'Propuesta de Vex' });
    expect(templateSaveOptions({})).toEqual({});
    expect(templateSaveOptions(undefined)).toEqual({});
  });
});
