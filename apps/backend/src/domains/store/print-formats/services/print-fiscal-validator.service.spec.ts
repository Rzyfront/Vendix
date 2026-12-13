import { Test, TestingModule } from '@nestjs/testing';
import { PrintFiscalValidatorService } from './print-fiscal-validator.service';
import { VendixHttpException } from 'src/common/errors';
import { PrintFormatDefinition } from '../interfaces/print-format.interface';

describe('PrintFiscalValidatorService', () => {
  let service: PrintFiscalValidatorService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [PrintFiscalValidatorService],
    }).compile();

    service = module.get<PrintFiscalValidatorService>(PrintFiscalValidatorService);
  });

  // `pos_sale_ticket` salió de esta canasta: desde la paridad FE exige leyenda
  // no fiscal (casos abajo). `kitchen_ticket` sigue siendo no fiscal sin
  // chequeos y preserva la intención del caso (B.6 intacto).
  it('should pass validation for non-fiscal formats without checks', () => {
    const nonFiscalDef: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [],
    };

    expect(() =>
      service.assertFiscalCompliance(
        'kitchen_ticket' as unknown as 'fiscal_electronic_invoice',
        nonFiscalDef,
      ),
    ).not.toThrow();
  });

  it('should reject fiscal invoice missing mandatory sections (CUFE, QR, items, totals)', () => {
    const invalidFiscalDef: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [
        { id: '1', type: 'header', title: 'Header', enabled: true, order: 1 },
        // missing cufe, qr, items, totals
      ],
    };

    expect(() =>
      service.assertFiscalCompliance('fiscal_electronic_invoice', invalidFiscalDef),
    ).toThrow(VendixHttpException);
  });

  it('should accept fiscal invoice with all mandatory sections enabled', () => {
    const validFiscalDef: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [
        { id: '1', type: 'fiscal_header', title: 'Header', enabled: true, order: 1 },
        { id: '2', type: 'fiscal_cufe_box', title: 'CUFE', enabled: true, order: 2 },
        { id: '3', type: 'items_table', title: 'Items', enabled: true, order: 3 },
        { id: '4', type: 'totals_summary', title: 'Totals', enabled: true, order: 4 },
        { id: '5', type: 'fiscal_qr_section', title: 'QR', enabled: true, order: 5 },
      ],
    };

    expect(() =>
      service.assertFiscalCompliance('fiscal_electronic_invoice', validFiscalDef),
    ).not.toThrow();
  });

  it('should reject custom fiscal template missing CUFE or QR tokens', () => {
    const invalidCustomDef: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [],
      custom_template: '<div>Factura de {{store.name}} pero sin QR ni CUFE</div>',
    };

    expect(() =>
      service.assertFiscalCompliance('fiscal_electronic_invoice', invalidCustomDef),
    ).toThrow(VendixHttpException);
  });

  // CP-DTLP-20260827 (Phase B.6) — dispatch_ticket es NO fiscal: aunque el
  // usuario suba una custom_template sin {{fiscal.cufe}}, NO debe lanzar
  // 422. Antes de B.6 la guarda vivía en una comparación explícita de dos
  // valores; ahora es declarativa via FISCAL_FORMATS.
  it('should NOT reject dispatch_ticket with custom_template missing CUFE (non-fiscal)', () => {
    const dispatchCustomDef: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [],
      custom_template: '<div>Despacho de {{customer.name}} sin CUFE (no aplica)</div>',
    };

    expect(() =>
      service.assertFiscalCompliance(
        'dispatch_ticket' as unknown as 'fiscal_electronic_invoice',
        dispatchCustomDef,
      ),
    ).not.toThrow();
  });

  // CP-DTLP-20260827 (Phase B.6) — quotation ya era no-fiscal antes; este test
  // fija el invariante de que ningún formato fuera de FISCAL_FORMATS dispara
  // PRINT_FISCAL_STRUCTURE_VIOLATION_001, sin importar qué tan "vacía" luzca
  // la custom_template.
  it('should NOT reject quotation with empty custom_template (non-fiscal baseline)', () => {
    const quotationEmptyDef: PrintFormatDefinition = {
      paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 18, copies: 1 },
      sections: [],
      custom_template: '',
    };

    expect(() =>
      service.assertFiscalCompliance('quotation', quotationEmptyDef),
    ).not.toThrow();
  });

  // CP-853-fix (paso 2) — la regla de la leyenda no fiscal del tiquete POS
  // salió de `assertFiscalCompliance` (impresión): un override guardado antes
  // de que la regla existiera NUNCA debe bloquear la impresión con 422.
  // Sigue viviendo en `assertSaveCompliance` (guardado en Hub / biblioteca).
  it('should NOT reject pos_sale_ticket without f_disclaimer when printing (assertFiscalCompliance)', () => {
    const def: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [
        {
          id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 6,
          fields: [
            { id: 'f_msg', key: 'receipts.receipt_footer', label: 'Mensaje', enabled: true, position: 'center' },
          ],
        },
      ],
    };

    expect(() =>
      service.assertFiscalCompliance('pos_sale_ticket', def),
    ).not.toThrow();
  });

  // Paridad FE — el tiquete POS exige leyenda no fiscal con código propio
  // (el invariante B.6 reserva PRINT_FISCAL_STRUCTURE_VIOLATION_001 a fiscales),
  // pero SOLO al guardar (`assertSaveCompliance`).
  it('should reject pos_sale_ticket structured without enabled f_disclaimer when saving (assertSaveCompliance)', () => {
    const def: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [
        {
          id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 6,
          fields: [
            { id: 'f_msg', key: 'receipts.receipt_footer', label: 'Mensaje', enabled: true, position: 'center' },
          ],
        },
      ],
    };

    let err: any;
    try {
      service.assertSaveCompliance('pos_sale_ticket', def);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('PRINT_TICKET_DISCLAIMER_REQUIRED_001');
  });

  it('should reject pos_sale_ticket custom without the disclaimer token when saving (assertSaveCompliance)', () => {
    const def: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [],
      custom_template: '<div>Ticket de {{store.name}} sin leyenda</div>',
    };

    let err: any;
    try {
      service.assertSaveCompliance('pos_sale_ticket', def);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.errorCode).toBe('PRINT_TICKET_DISCLAIMER_REQUIRED_001');
  });

  it('should accept pos_sale_ticket structured with enabled f_disclaimer when saving (assertSaveCompliance)', () => {
    const def: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [
        {
          id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 6,
          fields: [
            { id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled: true, position: 'center' },
          ],
        },
      ],
    };

    expect(() =>
      service.assertSaveCompliance('pos_sale_ticket', def),
    ).not.toThrow();
  });

  it('should reject a disabled footer or disabled disclaimer field when saving a structured POS ticket', () => {
    const disabledFooter: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [{ id: 'sec_footer', type: 'footer', title: 'Pie', enabled: false, order: 6,
        fields: [{ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled: true }] }],
    };
    const disabledField: PrintFormatDefinition = {
      ...disabledFooter,
      sections: [{ ...disabledFooter.sections![0], enabled: true,
        fields: [{ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled: false }] }],
    };
    expect(() => service.assertSaveCompliance('pos_sale_ticket', disabledFooter)).toThrow(VendixHttpException);
    expect(() => service.assertSaveCompliance('pos_sale_ticket', disabledField)).toThrow(VendixHttpException);
  });

  it('should accept pos_sale_ticket custom containing the disclaimer token when saving (assertSaveCompliance)', () => {
    const def: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [],
      custom_template: '<div>Ticket</div><p>{{document.non_fiscal_disclaimer}}</p>',
    };

    expect(() =>
      service.assertSaveCompliance('pos_sale_ticket', def),
    ).not.toThrow();
  });

  it('accepts the disclaimer token with or without inner whitespace and rejects a bare path (E-P2)', () => {
    const base: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [],
    };
    // QUI-1199 E-P2: el compilador resuelve `{{ ruta }}` igual que `{{ruta}}`
    // (D12), así que el validador acepta ambas formas.
    expect(() => service.assertSaveCompliance('pos_sale_ticket', {
      ...base, custom_template: '<p>{{  document.non_fiscal_disclaimer  }}</p>',
    })).not.toThrow();
    expect(() => service.assertSaveCompliance('pos_sale_ticket', {
      ...base, custom_template: '<p>{{document.non_fiscal_disclaimer_x}}</p>',
    })).toThrow(VendixHttpException);
    expect(() => service.assertSaveCompliance('pos_sale_ticket', {
      ...base, custom_template: '<p>document.non_fiscal_disclaimer</p>',
    })).toThrow(VendixHttpException);
    expect(() => service.assertSaveCompliance('pos_sale_ticket', {
      ...base, custom_template: '<p>{{document.non_fiscal_disclaimer}}</p>',
    })).not.toThrow();
  });

  it('should require the disclaimer token when custom_template is active, not a structured field', () => {
    const def: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [{ id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 6,
        fields: [{ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled: true }] }],
      custom_template: '  <p>Diseño propio sin token</p>  ',
    };
    expect(() => service.assertSaveCompliance('pos_sale_ticket', def)).toThrow(VendixHttpException);
  });

  it('should still enforce fiscal DIAN rules inside assertSaveCompliance', () => {
    const invalidFiscalDef: PrintFormatDefinition = {
      paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
      sections: [
        { id: '1', type: 'header', title: 'Header', enabled: true, order: 1 },
      ],
    };

    expect(() =>
      service.assertSaveCompliance('fiscal_electronic_invoice', invalidFiscalDef),
    ).toThrow(VendixHttpException);
  });

  /**
   * QUI-1200 (P7, S5, D10) · Como dueño de una tienda, en la factura
   * electrónica en hoja agrego una imagen. Si la pongo antes de los datos
   * fiscales o después de ellos, se guarda; si la pongo en medio (entre el
   * CUFE y el QR, por ejemplo), el editor me dice «En documentos fiscales las
   * imágenes van antes de los datos fiscales o después de ellos, nunca en
   * medio» y no guarda. Una contramarca de más de 15 % tampoco se guarda.
   */
  describe('QUI-1200 · imágenes en formatos fiscales', () => {
    const fiscalSections: PrintFormatDefinition['sections'] = [
      { id: 'sec_header', type: 'fiscal_header', title: 'Emisor', enabled: true, order: 10 },
      { id: 'sec_cufe', type: 'fiscal_cufe_box', title: 'CUFE', enabled: true, order: 20 },
      { id: 'sec_items', type: 'items_table', title: 'Items', enabled: true, order: 30 },
      { id: 'sec_totals', type: 'totals_summary', title: 'Totales', enabled: true, order: 40 },
      { id: 'sec_qr', type: 'fiscal_qr_section', title: 'QR', enabled: true, order: 50 },
      { id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 60 },
    ];
    const withImage = (order: number, image: Record<string, unknown> = {}, enabled = true): PrintFormatDefinition => ({
      paper: { format: 'letter', is_roll: false } as PrintFormatDefinition['paper'],
      sections: [
        ...fiscalSections,
        { id: 'img_1', type: 'image', title: 'Imagen', enabled, order, image: { source: 'store_logo', ...image } },
      ],
    });
    const BETWEEN = 'En documentos fiscales las imágenes van antes de los datos fiscales o después de ellos, nunca en medio.';

    it.each([
      ['antes del encabezado fiscal', 5],
      ['después del QR (último dato obligatorio)', 55],
      ['al final, después del pie', 99],
    ])('acepta una imagen en línea %s', (_label, order) => {
      expect(() => service.assertSaveCompliance('fiscal_electronic_invoice', withImage(order))).not.toThrow();
      expect(service.saveComplianceViolations('fiscal_electronic_invoice', withImage(order))).toEqual([]);
    });

    it.each(['fiscal_electronic_invoice', 'fiscal_credit_note', 'pos_electronic_invoice'])(
      'rechaza en %s una imagen en línea entre los datos fiscales, con el mensaje y el código fiscal',
      (format) => {
        for (const order of [15, 25, 45]) {
          let error: unknown;
          try {
            service.assertSaveCompliance(format as 'fiscal_electronic_invoice', withImage(order));
          } catch (caught) {
            error = caught;
          }
          expect(error).toBeInstanceOf(VendixHttpException);
          expect((error as VendixHttpException).message).toBe(BETWEEN);
          expect((error as VendixHttpException).getStatus()).toBe(422);
          expect(service.saveComplianceViolations(format as 'fiscal_electronic_invoice', withImage(order))).toEqual([
            'image_between:img_1',
          ]);
        }
      },
    );

    it('una imagen deshabilitada o en modo contramarca no desplaza nada', () => {
      expect(() => service.assertSaveCompliance('fiscal_electronic_invoice', withImage(25, {}, false))).not.toThrow();
      expect(() =>
        service.assertSaveCompliance('fiscal_electronic_invoice', withImage(25, { mode: 'watermark', opacity: 10 })),
      ).not.toThrow();
    });

    it('contramarca: hasta 15 % se guarda; más de 15 % se rechaza en fiscales', () => {
      expect(() =>
        service.assertSaveCompliance('fiscal_electronic_invoice', withImage(99, { mode: 'watermark', opacity: 15 })),
      ).not.toThrow();
      expect(() =>
        service.assertSaveCompliance('fiscal_electronic_invoice', withImage(99, { mode: 'watermark', opacity: 16 })),
      ).toThrow(
        'En documentos fiscales la contramarca va con una opacidad máxima de 15 %, para que el CUFE, el QR y los datos obligatorios se lean.',
      );
      expect(
        service.saveComplianceViolations('fiscal_electronic_invoice', withImage(99, { mode: 'watermark', opacity: 30 })),
      ).toEqual(['watermark_opacity']);
    });

    it('los formatos no fiscales no tienen estas reglas (imagen en medio y contramarca al 30 %)', () => {
      expect(() => service.assertSaveCompliance('quotation' as 'fiscal_electronic_invoice', withImage(25))).not.toThrow();
      expect(() =>
        service.assertSaveCompliance(
          'quotation' as 'fiscal_electronic_invoice',
          withImage(99, { mode: 'watermark', opacity: 30 }),
        ),
      ).not.toThrow();
    });

    it('al imprimir (assertFiscalCompliance) una definición vieja con la imagen en medio no bloquea: el compositor la omite', () => {
      expect(() => service.assertFiscalCompliance('fiscal_electronic_invoice', withImage(25))).not.toThrow();
    });

    it('la regla de imágenes se informa aunque falten secciones guardadas antes de la regla DIAN', () => {
      const legacy = withImage(25);
      legacy.sections = legacy.sections.filter((section) => section.type !== 'totals_summary');
      legacy.sections.push({ id: 'sec_doc', type: 'document_info', title: 'Doc', enabled: true, order: 48 });
      expect(() => service.assertSaveCompliance('fiscal_electronic_invoice', legacy)).toThrow(BETWEEN);
      expect(service.saveComplianceViolations('fiscal_electronic_invoice', legacy)).toEqual([
        'sections:Resumen de Totales e Impuestos',
        'image_between:img_1',
      ]);
    });
  });
});
