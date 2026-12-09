import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreatePrintTemplateDto, UpdatePrintTemplateDto } from './print-template.dto';

/** QUI-1199 r11 H11 · a name of only spaces is rejected; a padded one is trimmed. */
describe('Print template name', () => {
  const create = (name: unknown) =>
    plainToInstance(CreatePrintTemplateDto, { format_type: 'quotation', name, definition: { v: 2 } });

  it('rejects a name of only spaces when creating or renaming', () => {
    expect(JSON.stringify(validateSync(create('   ')))).toContain('La plantilla necesita un nombre.');
    const rename = plainToInstance(UpdatePrintTemplateDto, { name: '  \t ' });
    expect(JSON.stringify(validateSync(rename))).toContain('La plantilla necesita un nombre.');
  });

  it('trims the spaces around a real name', () => {
    const dto = create('  Cotización  ');
    expect(validateSync(dto)).toEqual([]);
    expect(dto.name).toBe('Cotización');
  });

  it('renaming may still omit the name', () => {
    expect(validateSync(plainToInstance(UpdatePrintTemplateDto, { description: 'x' }))).toEqual([]);
  });
});
