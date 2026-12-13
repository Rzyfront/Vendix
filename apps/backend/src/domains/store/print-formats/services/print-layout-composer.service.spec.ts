import { PrintLayoutComposerService, safeFontFamily } from './print-layout-composer.service';
import { PrintTemplateCompilerService } from './print-template-compiler.service';

/**
 * C.3 + C.4 — regla anti-huérfana (§5.3) y etiquetas desde la definición.
 * Prueba de regresión permanente: el compositor decide las filas fiscales
 * (no la configuración pura) y ningún rótulo sale literal pudiendo leerse.
 */
describe('PrintLayoutComposerService — renderTotalsSection (C.3/C.4)', () => {
  const service = new PrintLayoutComposerService({
    escapeHtml: (v: any) => String(v ?? ''),
  } as any);

  const sectionNoFields: any = { id: 'sec_totals' };

  function dataWith(over: any = {}): any {
    return {
      totals: {
        subtotal: 100000,
        discount_total: 0,
        tax_total: 19000,
        withholding_total: 0,
        tip_amount: 0,
        shipping_total: 0,
        grand_total: 119000,
        grand_total_in_words: 'ciento diecinueve mil pesos',
        amount_received: 119000,
        change_due: 0,
      },
      document: { payment_method: 'Efectivo' },
      ...over,
    };
  }

  function render(section: any, data: any, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    return (service as any).renderTotalsSection(section, data, mode);
  }

  it('paridad: payload viejo sin base fiscal y sin fields pinta como antes con impuesto en cero', () => {
    const html = render(sectionNoFields, dataWith({ totals: { ...dataWith().totals, tax_total: 0, grand_total: 100000 } }));
    expect(html).toContain('Subtotal:');
    expect(html).toContain('TOTAL:');
    expect(html).not.toContain('vat-included-note');
  });

  it('taxable_base con desglose e impuesto > 0 muestra Subtotal e Impuestos', () => {
    const html = render(
      sectionNoFields,
      dataWith({ money_basis: 'taxable_base', prints_vat_breakdown: true }),
    );
    expect(html).toContain('Subtotal:');
    expect(html).toContain('Impuestos (IVA):');
  });

  it('taxable_base sin desglose e impuesto > 0 no deja fila huerfana', () => {
    const html = render(sectionNoFields, dataWith({ money_basis: 'taxable_base' }));
    expect(html).not.toContain('Subtotal:');
    expect(html).not.toContain('Impuestos (IVA):');
    expect(html).toContain('TOTAL:');
  });

  it('gross con desglose e impuesto > 0 esconde Subtotal e impuesto y deja nota fuera de la tabla', () => {
    const html = render(
      sectionNoFields,
      dataWith({ money_basis: 'gross', prints_vat_breakdown: true }),
    );
    expect(html).not.toContain('Subtotal:');
    expect(html).not.toContain('Impuestos (IVA):');
    expect(html).toContain('IVA incluido:');
    expect(html.indexOf('IVA incluido:')).toBeGreaterThan(html.indexOf('</table>'));
  });

  it('custom_label de la definicion llega al papel (F-147)', () => {
    const section: any = {
      id: 'sec_totals',
      fields: [{ id: 'f_sub', key: 'order.subtotal_amount', custom_label: 'Base gravable' }],
    };
    const html = render(
      section,
      dataWith({ money_basis: 'taxable_base', prints_vat_breakdown: true }),
    );
    expect(html).toContain('Base gravable:');
  });

  it('label de la definicion vale cuando no hay custom_label (precedencia C.4)', () => {
    const section: any = {
      id: 'sec_totals',
      fields: [{ id: 'f_tot', key: 'order.grand_total', label: 'Total a pagar' }],
    };
    const html = render(section, dataWith({}));
    expect(html).toContain('Total a pagar:');
  });

  it('los once rotulos salen de la definicion, ninguno literal (C.4)', () => {
    const ids = ['f_sub', 'f_disc', 'f_ship', 'f_tax', 'f_reten', 'f_tip', 'f_tot', 'f_words', 'f_paym', 'f_recv', 'f_chg'];
    const section: any = {
      id: 'sec_totals',
      fields: ids.map((id, i) => ({ id, key: `k.${id}`, custom_label: `L${i}` })),
    };
    const html = render(
      section,
      dataWith({
        money_basis: 'taxable_base',
        prints_vat_breakdown: true,
        totals: {
          ...dataWith().totals,
          discount_total: 1,
          withholding_total: 1,
          tip_amount: 1,
          shipping_total: 1,
          amount_received: 1,
          change_due: 1,
          grand_total_in_words: 'x',
        },
        document: { payment_method: 'Efectivo', amount_received: 1, change_due: 1 },
      }),
    );
    for (let i = 0; i < ids.length; i++) {
      expect(html).toContain(`L${i}`);
    }
    for (const literal of ['Subtotal:', 'Descuento:', 'TOTAL:', 'Recibido:', 'Cambio:']) {
      expect(html).not.toContain(`>${literal}<`);
    }
  });

  it('taxable_base con desglose e impuesto = 0 muestra Subtotal sin fila de impuesto (combinacion §2.3 #2)', () => {
    const html = render(
      sectionNoFields,
      dataWith({
        money_basis: 'taxable_base',
        prints_vat_breakdown: true,
        totals: { ...dataWith().totals, tax_total: 0, grand_total: 100000 },
      }),
    );
    expect(html).toContain('Subtotal:');
    expect(html).not.toContain('Impuestos (IVA):');
    expect(html).not.toContain('IVA incluido:');
  });

  it('gross con desglose e impuesto = 0 no deja Subtotal ni nota (combinacion §2.3 #5)', () => {
    const html = render(
      sectionNoFields,
      dataWith({
        money_basis: 'gross',
        prints_vat_breakdown: true,
        totals: { ...dataWith().totals, tax_total: 0, grand_total: 100000 },
      }),
    );
    expect(html).not.toContain('Subtotal:');
    expect(html).not.toContain('Impuestos (IVA):');
    expect(html).not.toContain('IVA incluido:');
    expect(html).toContain('TOTAL:');
  });

  it('gross sin gate fiscal esconde Subtotal e Impuestos y NO agrega la nota (combinacion §2.3 #6)', () => {
    const html = render(
      sectionNoFields,
      dataWith({ money_basis: 'gross', prints_vat_breakdown: false }),
    );
    expect(html).not.toContain('Subtotal:');
    expect(html).not.toContain('Impuestos (IVA):');
    expect(html).not.toContain('IVA incluido:');
    expect(html).toContain('TOTAL:');
  });

  it('tokenized conserva la conducta del editor: muestra las filas activas aunque sea gross', () => {
    const html = render(
      sectionNoFields,
      dataWith({ money_basis: 'gross', prints_vat_breakdown: true }),
      'tokenized',
    );
    expect(html).toContain('Subtotal:');
  });
});

/**
 * F-102 — el editor (`tokenized`) no puede afirmar un tributo que no calculó
 * nadie. Antes del fix, sin tributos reales (`taxes: []` — el caso de
 * remisión/ticket de cocina/certificados de retención, que NUNCA los
 * declaran) el modo tokenized inyectaba `{ name: 'IVA', rate: 19,
 * base_amount: 100000, tax_amount: 19000 }` como si fuera dato real, en un
 * documento cuyo render real (`mode !== 'tokenized'`) descarta la sección
 * completa un renglón más abajo. El comerciante diseñaba el formato viendo
 * una tarifa que el papel jamás reproduce.
 */
describe('PrintLayoutComposerService — renderTaxBreakdownSection (F-102)', () => {
  const service = new PrintLayoutComposerService({
    escapeHtml: (v: any) => String(v ?? ''),
  } as any);

  function render(data: any, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    return (service as any).renderTaxBreakdownSection(data, mode);
  }

  it('render real sin tributos descarta la sección completa (remisión, ticket de cocina, etc.)', () => {
    const html = render({ taxes: [] });
    expect(html).toBe('');
  });

  it('render real CON tributos sí la pinta, con los valores reales', () => {
    const html = render({
      taxes: [
        {
          name: 'IVA',
          rate: 19,
          base_amount: 549000,
          tax_amount: 104310,
          base_formatted: '$549.000',
          tax_formatted: '$104.310',
        },
      ],
    });
    expect(html).toContain('DISCRIMINACIÓN DE IMPUESTOS');
    expect(html).toContain('IVA (19%)');
    expect(html).toContain('$104.310');
  });

  it('REGRESIÓN F-102: tokenized sin tributos ya NO fabrica un IVA del 19% que el papel nunca imprime', () => {
    const html = render({ taxes: [] }, 'tokenized');
    expect(html).not.toContain('19%');
    expect(html).not.toContain('100000');
    expect(html).not.toContain('19000');
  });

  it('tokenized sin tributos pinta una fila plantilla ligada a tokens, no un dato inventado', () => {
    const html = render({ taxes: [] }, 'tokenized');
    expect(html).toContain('DISCRIMINACIÓN DE IMPUESTOS');
    expect(html).toContain('data-token="tax.name"');
    expect(html).toContain('data-token="tax.rate"');
    expect(html).toContain('data-token="tax.base_amount"');
    expect(html).toContain('data-token="tax.tax_amount"');
  });

  it('tokenized con tributos reales (sample) también usa la fila plantilla, igual que la tabla de items', () => {
    // Paridad con `renderItemsTableSection`: en tokenized SIEMPRE es una
    // fila-plantilla con pills, sin importar cuántas filas reales existan.
    const html = render(
      { taxes: [{ name: 'IVA', rate: 19, base_amount: 549000, tax_amount: 104310 }] },
      'tokenized',
    );
    expect(html).toContain('data-token="tax.rate"');
    expect(html).not.toContain('104310');
  });
});

/**
 * QUI-890 — el tiquete pinta el nombre real del tributo (INC/IVA/…) en vez
 * de inventar "IVA". Reglas: un solo tipo → "Impuestos (INC)" + "INC
 * incluido:"; mixto → "Impuestos" + "IVA incluido:"; sin filas → defaults
 * históricos. Fila sin `tax_type` cuenta como IVA (contrato fiscal).
 */
describe('PrintLayoutComposerService — etiquetas de tributo (QUI-890)', () => {
  const service = new PrintLayoutComposerService({
    escapeHtml: (v: any) => String(v ?? ''),
  } as any);

  const sectionNoFields: any = { id: 'sec_totals' };

  function dataWithTaxes(taxes: any[], over: any = {}): any {
    return {
      totals: {
        subtotal: 100000,
        discount_total: 0,
        tax_total: 8000,
        withholding_total: 0,
        tip_amount: 0,
        shipping_total: 0,
        grand_total: 108000,
        amount_received: 108000,
        change_due: 0,
      },
      document: {},
      taxes,
      ...over,
    };
  }

  function render(data: any, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    return (service as any).renderTotalsSection(sectionNoFields, data, mode);
  }

  const incRow = {
    name: 'Impoconsumo 8%',
    rate: 8,
    base_amount: 100000,
    tax_amount: 8000,
    tax_type: 'inc',
  };

  it('un solo tipo INC titula "Impuestos (INC):"', () => {
    const html = render(
      dataWithTaxes([incRow], {
        money_basis: 'taxable_base',
        prints_vat_breakdown: true,
      }),
    );
    expect(html).toContain('Impuestos (INC):');
    expect(html).not.toContain('Impuestos (IVA):');
  });

  it('tributos mixtos titulan "Impuestos:" genérico', () => {
    const html = render(
      dataWithTaxes(
        [incRow, { name: 'IVA', rate: 19, base_amount: 0, tax_amount: 0 }],
        { money_basis: 'taxable_base', prints_vat_breakdown: true },
      ),
    );
    expect(html).toContain('Impuestos:');
    expect(html).not.toContain('Impuestos (INC):');
    expect(html).not.toContain('Impuestos (IVA):');
  });

  it('precio bruto con INC deja "INC incluido:" (no "IVA incluido:")', () => {
    const html = render(
      dataWithTaxes([incRow], {
        money_basis: 'gross',
        prints_vat_breakdown: true,
      }),
    );
    expect(html).toContain('INC incluido:');
    expect(html).not.toContain('IVA incluido:');
  });

  it('resolveTaxCode: tipo tipado, si no IVA (nunca deriva del nombre)', () => {
    const svc = service as any;
    expect(svc.resolveTaxCode('inc')).toBe('INC');
    expect(svc.resolveTaxCode(undefined)).toBe('IVA');
    expect(svc.resolveTaxCode('')).toBe('IVA');
  });
});

describe('PrintLayoutComposerService — propina fuera del TOTAL (tip_outside_total)', () => {
  const service = new PrintLayoutComposerService({
    escapeHtml: (v: any) => String(v ?? ''),
  } as any);
  const base = {
    subtotal: 5000, discount_total: 0, tax_total: 0, shipping_total: 0,
    grand_total: 5000, grand_total_formatted: '$5.000,00',
    grand_total_in_words: 'cinco mil pesos',
    tip_amount: 5000, tip_amount_formatted: '$5.000,00',
  };
  const render = (totals: any, mode: 'dummy' | 'tokenized' = 'dummy'): string =>
    (service as any).renderTotalsSection({ id: 'sec_totals' }, { totals, document: {} }, mode);

  it('con tip_outside_total pinta Propina voluntaria y Total pagado tras TOTAL y antes de letras', () => {
    const html = render({ ...base, tip_outside_total: true, total_paid: 10000, total_paid_formatted: '$10.000,00' });
    const iTot = html.indexOf('data-element-id="f_tot"');
    const iTip = html.indexOf('data-element-id="f_tip"');
    const iPaid = html.indexOf('data-element-id="f_total_paid"');
    const iWords = html.indexOf('data-element-id="f_words"');
    expect(iTot).toBeGreaterThan(-1);
    expect(iTip).toBeGreaterThan(iTot);
    expect(iPaid).toBeGreaterThan(iTip);
    expect(iWords).toBeGreaterThan(iPaid);
    expect(html).toContain('Propina voluntaria:');
    expect(html).toContain('$10.000,00');
    expect(html).toContain('total-paid-row');
  });

  it('sin tip_outside_total la propina va antes del TOTAL (comportamiento actual)', () => {
    const html = render(base);
    expect(html).toContain('Propina:');
    expect(html.indexOf('data-element-id="f_tip"')).toBeLessThan(html.indexOf('data-element-id="f_tot"'));
    expect(html).not.toContain('f_total_paid');
  });
});

describe('PrintLayoutComposerService — adiciones por línea (QUI-994)', () => {
  const service = new PrintLayoutComposerService({
    escapeHtml: (v: any) => String(v ?? ''),
  } as any);

  const definition: any = {
    columns: [
      { id: 'c_name', key: 'product_name', label: 'Producto', enabled: true, width_percent: 70, align: 'left' },
      { id: 'c_total', key: 'total_price', label: 'Total', enabled: true, width_percent: 30, align: 'right' },
    ],
  };

  const line = (over: any = {}) => ({
    index: 1,
    product_name: 'Torta personalizada',
    quantity: 1,
    unit_price: 95000,
    total_price: 95000,
    ...over,
  });

  function render(data: any): string {
    return (service as any).renderItemsTableSection({ id: 'sec_items' }, definition, data, 'dummy');
  }

  it('el recibo de venta pinta cada adición y la nota de la línea', () => {
    const html = render({
      document: {},
      items: [
        line({
          addons: [{ name: 'Arequipe', note: 'Bien cargado' }, { name: 'Velas' }],
          notes: 'Escribir "Feliz"',
        }),
      ],
    });
    expect(html).toContain('<small class="item-sub item-modifier">+ Arequipe — Bien cargado</small>');
    expect(html).toContain('<small class="item-sub item-modifier">+ Velas</small>');
    expect(html).toContain('<small class="item-note">Nota: Escribir "Feliz"</small>');
  });

  it('una línea sin adiciones no agrega sublíneas de adición', () => {
    const html = render({ document: {}, items: [line()] });
    expect(html).not.toContain('item-modifier');
  });

  it('con show_notes apagado la adición sale sin su nota, igual que la línea', () => {
    const html = (service as any).renderItemsTableSection(
      { id: 'sec_items', show_notes: false },
      definition,
      {
        document: {},
        items: [line({ addons: [{ name: 'Arequipe', note: 'Bien cargado' }], notes: 'Escribir "Feliz"' })],
      },
      'dummy',
    );
    expect(html).toContain('<small class="item-sub item-modifier">+ Arequipe</small>');
    expect(html).not.toContain('Bien cargado');
    expect(html).not.toContain('item-note');
  });

  // QUI-1152 — la cita del servicio va en su propia sublínea, sin «Nota:».
  it('la cita del servicio sale sin el rótulo «Nota:» y la nota de la persona sigue con él', () => {
    const html = render({
      document: {},
      items: [line({ booking_summary: 'Reserva 12/12/2026 09:00 · Ana Gómez', notes: 'Traer bloqueador' })],
    });
    expect(html).toContain('<small class="item-sub item-booking">Reserva 12/12/2026 09:00 · Ana Gómez</small>');
    expect(html).toContain('<small class="item-note">Nota: Traer bloqueador</small>');
    expect(html).not.toContain('Nota: Reserva');
  });

  it('con show_notes apagado la cita no se imprime, igual que la nota', () => {
    const html = (service as any).renderItemsTableSection(
      { id: 'sec_items', show_notes: false },
      definition,
      { document: {}, items: [line({ booking_summary: 'Reserva 12/12/2026 09:00', notes: 'Traer bloqueador' })] },
      'dummy',
    );
    expect(html).not.toContain('item-booking');
    expect(html).not.toContain('Reserva 12/12/2026');
  });

  it('fuera de la comanda de cocina, modifiers no se pinta (como antes)', () => {
    const html = render({ document: {}, items: [line({ modifiers: ['Sin cebolla'] })] });
    expect(html).not.toContain('Sin cebolla');
  });

  it('la comanda de cocina sigue pintando sus exclusiones', () => {
    const html = render({
      document: { is_kitchen_ticket: true },
      items: [line({ modifiers: ['Sin cebolla'] })],
    });
    expect(html).toContain('<small class="item-sub item-modifier">Sin cebolla</small>');
  });
});

describe('PrintLayoutComposerService — política de cancelación en el footer (QUI-1015)', () => {
  const service = new PrintLayoutComposerService({
    escapeHtml: (v: any) =>
      String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  } as any);

  function renderFooter(document: any): string {
    return (service as any).renderFooterSection(
      { id: 'sec_footer', fields: [] },
      { document, receipts: {} },
      'dummy',
    );
  }

  it('pinta la política escapada cuando el documento la trae', () => {
    const html = renderFooter({ cancellation_policy_text: 'Se retiene <el 50%> del anticipo' });
    expect(html).toContain('footer-cancellation-policy');
    expect(html).toContain('Se retiene &lt;el 50%&gt; del anticipo');
  });

  it('sin política la salida no la incluye (comportamiento previo)', () => {
    expect(renderFooter({})).not.toContain('footer-cancellation-policy');
    expect(renderFooter({ cancellation_policy_text: '  ' })).not.toContain('footer-cancellation-policy');
  });
});

/**
 * QUI-1199 (r3 H4, H6): tamano y peso por bloque, y margenes laterales
 * asimetricos. Regla de oro: sin `section.style` y con margenes simetricos
 * la salida es byte-identica a la de antes.
 */
describe('PrintLayoutComposerService — style por bloque y margenes asimetricos (QUI-1199 r3)', () => {
  const service = new PrintLayoutComposerService({
    escapeHtml: (v: any) => String(v ?? ''),
    compile: (tpl: string) => ({ compiled: tpl }),
  } as any);

  function definition(over: { paper?: any; style?: any } = {}): any {
    return {
      version: 2,
      paper: {
        format: 'letter',
        width_mm: 216,
        is_roll: false,
        margin_mm: 12,
        ...(over.paper ?? {}),
      },
      sections: [
        {
          id: 'sec_notes',
          type: 'custom_text',
          title: 'Notas',
          enabled: true,
          order: 1,
          custom_content: '<p>Gracias</p>',
          ...(over.style ? { style: over.style } : {}),
        },
      ],
      columns: [],
    };
  }

  const data: any = { store: {}, document: {}, totals: {}, items: [] };
  const compose = (def: any) => service.compose(def, data, 'dummy');

  it('sin style el bloque sale igual que antes (sin envoltorio ni CSS nuevo)', () => {
    const html = compose(definition());
    expect(html).not.toContain('vx-sec-');
    expect(html).toContain(
      '<div class="print-section section-custom_text" data-section-id="sec_notes"><p>Gracias</p></div>',
    );
  });

  it('un style invalido se ignora y la salida es la de antes', () => {
    const plain = compose(definition());
    expect(compose(definition({ style: { font_size_pt: 99, font_weight: 'heavy' } }))).toBe(plain);
    expect(compose(definition({ style: {} }))).toBe(plain);
  });

  it('el tamano y el peso se aplican solo al bloque que los pide', () => {
    const html = compose(definition({ style: { font_size_pt: 12, font_weight: 'bold' } }));
    expect(html).toContain('<div class="vx-sec-size vx-sec-weight" style="font-size: 12pt; font-weight: bold">');
    expect(html).toContain('.vx-sec-size * { font-size: inherit !important; }');
    expect(html).toContain('.vx-sec-weight * { font-weight: inherit !important; }');
  });

  it('solo el tamano pide solo la regla de tamano', () => {
    const html = compose(definition({ style: { font_size_pt: 8 } }));
    expect(html).toContain('<div class="vx-sec-size" style="font-size: 8pt">');
    expect(html).not.toContain('.vx-sec-weight');
  });

  it('margenes simetricos: ninguna regla de pantalla nueva', () => {
    const html = compose(definition({ paper: { margin_left_mm: 10, margin_right_mm: 10 } }));
    expect(html).not.toContain('@media screen');
  });

  it('margenes laterales asimetricos: la vista previa parte del margen izquierdo, la impresion no cambia', () => {
    const html = compose(definition({ paper: { margin_left_mm: 20, margin_right_mm: 8 } }));
    expect(html).toContain('@media screen { .print-container { margin: 0 0 0 20mm; } }');
    expect(html).toContain('margin: 12mm 8mm 12mm 20mm;');
    expect(html).toContain('margin: 0 auto;');
  });
});

describe('PrintLayoutComposerService — valores de la definición escapados (QUI-1199 r4 H14)', () => {
  const compiler = new PrintTemplateCompilerService();
  const service = new PrintLayoutComposerService(compiler);
  const data: any = { store: {}, document: {}, totals: {}, items: [] };

  it('el id de una sección sale escapado en el atributo y una fuente con CSS queda como texto entre comillas', () => {
    const html = service.compose(
      {
        v: 2,
        paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 12 },
        styles: { font_family: 'Arial;}</style><b>x' },
        sections: [
          { id: 'a"><i>', type: 'custom_text', title: 'X', enabled: true, order: 1, custom_content: '<p>Hola</p>' },
        ],
        columns: [],
      } as any,
      data,
      'dummy',
    );
    expect(html).toContain('data-section-id="a&quot;&gt;&lt;i&gt;"');
    expect(html).not.toContain('</style><b>');
    expect(html).toContain('font-family: "Arial;}\\3c /style>\\3c b>x"');
  });

  it('r9 H13 · las etiquetas personalizadas (NIT, teléfono, cliente) salen escapadas', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const html = service.compose(
      {
        v: 2,
        paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 12 },
        sections: [
          {
            id: 'sec_header', type: 'header', title: 'H', enabled: true, order: 1,
            fields: [
              { id: 'f_nit', key: 'store.tax_id', enabled: true, custom_label: evil },
              { id: 'f_phone', key: 'store.phone', enabled: true, custom_label: evil },
            ],
          },
          {
            id: 'sec_customer', type: 'customer_info', title: 'C', enabled: true, order: 2,
            fields: [
              { id: 'f_cnit', key: 'customer.tax_id', enabled: true, custom_label: evil },
              { id: 'f_cphone', key: 'customer.phone', enabled: true, custom_label: evil },
              { id: 'f_cemail', key: 'customer.email', enabled: true, custom_label: evil },
            ],
          },
        ],
        columns: [],
      } as any,
      {
        ...data,
        store: { name: 'Tienda', tax_id: '900', phone: '601' },
        customer: { name: 'Ana', tax_id: '10', phone: '300', email: 'a@b.co' },
      },
      'dummy',
    );
    expect(html).not.toContain('<img src=x');
    expect(html.match(/&lt;img src=x onerror=alert\(1\)&gt;: /g)?.length).toBe(5);
  });

  it('safeFontFamily acepta pilas CSS reales y vuelve texto lo demás', () => {
    expect(safeFontFamily("'Courier New', Courier, monospace")).toBe("'Courier New', Courier, monospace");
    expect(safeFontFamily('Arial; color: red')).toBe('"Arial; color: red"');
    expect(safeFontFamily('a"b\\c\nd')).toBe('"a\\"b\\\\c d"');
    expect(safeFontFamily('')).toBeNull();
  });

  it('r6 H16 · una fuente guardada antes del patrón (tilde, paréntesis) se sigue imprimiendo con su nombre', () => {
    expect(safeFontFamily("'Montserrat (Bold)', Avenir Próxima, sans-serif")).toBe(
      '"Montserrat (Bold)", "Avenir Próxima", sans-serif',
    );
    const html = service.compose(
      {
        v: 2,
        paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 12 },
        styles: { font_family: 'Gótica, serif' },
        sections: [],
        columns: [],
      } as any,
      data,
      'dummy',
    );
    expect(html).toContain('font-family: "Gótica", serif');
    expect(html).not.toContain("-apple-system, BlinkMacSystemFont");
  });
});

/**
 * QUI-1199 r6 H9 · A definition written by hand or proposed by Vex cannot
 * inject markup through the ids, keys or types it carries into attributes.
 */
describe('PrintLayoutComposerService — atributos escapados (QUI-1199 r6 H9)', () => {
  const service = new PrintLayoutComposerService(new PrintTemplateCompilerService());
  const evil = 'x"><img src=//evil/a>';
  const data: any = { store: { name: 'Tienda' }, document: { number: 'POS-1' }, totals: {}, items: [{ product_name: 'Café' }], x: 'valor' };

  const definition = (sections: any[], columns: any[] = []): any => ({
    version: 2,
    paper: { format: 'letter', width_mm: 216, is_roll: false, margin_mm: 12 },
    sections,
    columns,
  });

  it.each(['dummy', 'tokenized'] as const)('en modo %s ningún id, key ni tipo abre una etiqueta', (mode) => {
    const html = service.compose(
      definition(
        [
          { id: 'sec_a', type: 'generic', enabled: true, order: 1, fields: [{ id: evil, key: evil, label: 'Campo', enabled: true }] },
          { id: 'sec_b', type: evil, enabled: true, order: 2, custom_content: '<p>Hola</p>' },
          { id: 'sec_items', type: 'items', enabled: true, order: 3 },
        ],
        [{ id: 'col_x', key: evil, label: 'Columna', enabled: true, width_percent: 100, align: 'left' }],
      ),
      data,
      mode,
    );
    expect(html).not.toContain('<img src=//evil');
    expect(html).not.toContain('"><img');
  });
});
