import { describeDefinitionErrors } from './describe-definition-errors';
import { validatePrintFormatDefinition } from './ajv-instance';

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
