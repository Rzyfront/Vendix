import { describeDefinitionErrors } from './describe-definition-errors';
import { validatePrintFormatDefinition } from './ajv-instance';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreatePrintTemplateDto, PRINT_DEFINITION_MAX_SERIALIZED_LENGTH } from '../dto/print-template.dto';
import { UpdatePrintFormatConfigDto } from '../dto/print-format-config.dto';

// QUI-1199 E-P3/E-P4/E-P6: el 422 de la definición decía «schema validation
// failed …» en inglés. Cada causa real del editor tiene su frase en español.
describe('describeDefinitionErrors', () => {
  const paper = { format: 'thermal_80' };

  it('E-P3: orden decimal de una sección soltada en el lienzo', () => {
    const { errors } = validatePrintFormatDefinition({
      v: 2,
      paper,
      sections: [{ id: 's1', type: 'custom_text', title: 'X', enabled: true, order: 1.5 }],
    });
    expect(describeDefinitionErrors(errors)).toBe(
      'No se puede guardar el formato: el orden de las secciones debe ser un número entero.',
    );
  });

  it('r7 H12: una definición con cientos de secciones o columnas se rechaza con su motivo', () => {
    const section = (i: number) => ({ id: `s${i}`, type: 'custom_text', title: 'X', enabled: true, order: i });
    const { valid, errors } = validatePrintFormatDefinition({ v: 2, paper, sections: Array.from({ length: 61 }, (_, i) => section(i)) });
    expect(valid).toBe(false);
    expect(describeDefinitionErrors(errors)).toBe('No se puede guardar el formato: el formato admite como máximo 60 secciones.');
    expect(validatePrintFormatDefinition({ v: 2, paper, sections: Array.from({ length: 60 }, (_, i) => section(i)) }).valid).toBe(true);

    const columns = Array.from({ length: 21 }, (_, i) => ({ id: `c${i}`, width_percent: 1 }));
    expect(describeDefinitionErrors(validatePrintFormatDefinition({ v: 2, paper, columns }).errors)).toContain(
      'la tabla admite como máximo 20 columnas',
    );
  });

  it('r7 H12: la definición y los overrides tienen tope de tamaño total, aunque cada texto quepa', () => {
    const big = { v: 2, paper, sections: [{ id: 's', type: 'custom_text', title: 'X', enabled: true, order: 1, custom_content: 'x'.repeat(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH) }] };
    const create = plainToInstance(CreatePrintTemplateDto, { format_type: 'pos_sale_ticket', name: 'Grande', definition: big });
    expect(validateSync(create).map((error) => error.property)).toEqual(['definition']);
    expect(validateSync(plainToInstance(UpdatePrintFormatConfigDto, { overrides: big })).map((error) => error.property)).toEqual(['overrides']);
    const normal = plainToInstance(CreatePrintTemplateDto, { format_type: 'pos_sale_ticket', name: 'Normal', definition: { v: 2, paper } });
    expect(validateSync(normal)).toEqual([]);
  });

  it('E-P4: llaves desbalanceadas en la plantilla personalizada', () => {
    const { errors } = validatePrintFormatDefinition({ v: 2, paper, custom_template: '{{{{ store.name }}' });
    expect(describeDefinitionErrors(errors)).toBe(
      'No se puede guardar el formato: la plantilla personalizada tiene llaves sin cerrar (2 «{{» y 1 «}}»).',
    );
  });

  it('r4 H14: un id de sección con HTML o una fuente con CSS se rechazan con su motivo', () => {
    const sectionId = validatePrintFormatDefinition({
      v: 2,
      paper,
      sections: [{ id: 'a"><img src=x>', type: 'custom_text', title: 'X', enabled: true, order: 1 }],
    });
    expect(describeDefinitionErrors(sectionId.errors)).toBe(
      'No se puede guardar el formato: el identificador de una sección o columna solo admite letras, números, «_» y «-».',
    );
    const font = validatePrintFormatDefinition({ v: 2, paper, styles: { font_family: 'Arial;}</style><b>' } });
    expect(describeDefinitionErrors(font.errors)).toBe(
      'No se puede guardar el formato: la fuente solo admite nombres de fuentes separados por comas.',
    );
    expect(
      validatePrintFormatDefinition({
        v: 2,
        paper,
        styles: { font_family: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" },
        sections: [{ id: 'sec_new_1733', type: 'custom_text', title: 'X', enabled: true, order: 1 }],
      }).valid,
    ).toBe(true);
  });

  it('E-P6: columnas que no suman 100 %', () => {
    const { errors } = validatePrintFormatDefinition({
      v: 2,
      paper,
      columns: [
        { id: 'a', width_percent: 60, enabled: true },
        { id: 'b', width_percent: 30, enabled: true },
      ],
    });
    expect(describeDefinitionErrors(errors)).toContain(
      'los anchos de las columnas visibles deben sumar 100 % (hoy suman 90 %)',
    );
  });

  it('usa el encabezado indicado y resume cuando hay muchas causas', () => {
    const many = [
      { keyword: 'columnsWidthSum100', params: { total: 80 } },
      { instancePath: '/sections/0/order' },
      { instancePath: '/paper/width_mm' },
      { instancePath: '/custom_template' },
    ];
    expect(describeDefinitionErrors(many, 'No se puede previsualizar el borrador')).toBe(
      'No se puede previsualizar el borrador: los anchos de las columnas visibles deben sumar 100 % (hoy suman 80 %); ' +
        'el orden de las secciones debe ser un número entero; la configuración del papel no es válida (y 1 más).',
    );
  });
});
