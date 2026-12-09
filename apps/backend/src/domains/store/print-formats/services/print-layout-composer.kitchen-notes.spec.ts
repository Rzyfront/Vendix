import { PrintLayoutComposerService } from './print-layout-composer.service';
import { PrintTemplateCompilerService } from './print-template-compiler.service';

/**
 * Hotfix G — "todas las notas llegan a la comanda, en buen formato".
 *
 * The printed kitchen ticket always carries the order note and every item
 * note, keeps their line breaks and wraps long unbroken text to the paper.
 */
describe('PrintLayoutComposerService — notas en la comanda de cocina (hotfix G)', () => {
  const compiler = new PrintTemplateCompilerService();
  const service = new PrintLayoutComposerService(compiler);

  const LONG_UNBROKEN = 'https://example.com/' + 'x'.repeat(180);
  const MULTILINE = 'Sin cebolla\nSalsa aparte\nBien cocido';

  const kitchenDefinition = (sections: any[]): any => ({
    v: 2,
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 1.5 },
    styles: { font_size_base_pt: 11 },
    sections,
    columns: [
      { id: 'col_qty', key: 'quantity', label: 'Cant.', enabled: true, width_percent: 25, align: 'center' },
      { id: 'col_desc', key: 'product_name', label: 'Plato', enabled: true, width_percent: 75, align: 'left' },
    ],
  });

  const itemsSection = (over: any = {}) => ({
    id: 'sec_items',
    type: 'kitchen_items',
    enabled: true,
    order: 1,
    ...over,
  });
  const notesSection = (over: any = {}) => ({
    id: 'sec_notes',
    type: 'custom_notes',
    enabled: true,
    order: 2,
    ...over,
  });

  const kitchenData = (docOver: any = {}, itemOver: any = {}): any => ({
    store: {},
    totals: {},
    document: { is_kitchen_ticket: true, notes: MULTILINE, ...docOver },
    items: [
      {
        index: 1,
        product_name: 'Hamburguesa',
        quantity: 1,
        unit_price: 0,
        total_price: 0,
        notes: `${MULTILINE}\n${LONG_UNBROKEN}`,
        ...itemOver,
      },
    ],
  });

  it('pinta la nota de la orden y la del ítem completas, con sus saltos de línea', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection(), notesSection()]),
      kitchenData(),
      'dummy',
    );
    expect(html).toContain('Nota de la orden');
    expect(html).toContain(`<div class="notes-body">${MULTILINE}</div>`);
    expect(html).toContain(
      `<small class="item-note item-note--kitchen">Nota: ${MULTILINE}\n${LONG_UNBROKEN}</small>`,
    );
  });

  it('la nota del ítem conserva saltos, parte textos sin espacios y se imprime legible', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection(), notesSection()]),
      kitchenData(),
      'dummy',
    );
    const rule = html.match(/\.item-note \{[^}]*\}/)?.[0] ?? '';
    expect(rule).toContain('white-space: pre-line');
    expect(rule).toContain('overflow-wrap: anywhere');
    const kitchenRule = html.match(/\.item-note--kitchen \{[^}]*\}/)?.[0] ?? '';
    expect(kitchenRule).toContain('font-size: 11pt');
    expect(html).toMatch(/body\.print-roll \.item-note--kitchen,[\s\S]*?font-weight: 700 !important/);
    // The note body keeps the breaks too.
    expect(html).toMatch(/\.notes-body \{[^}]*white-space: pre-wrap/);
  });

  it('con «mostrar notas» apagado en la plantilla, la comanda igual imprime la nota del ítem', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection({ show_notes: false }), notesSection()]),
      kitchenData(),
      'dummy',
    );
    expect(html).toContain('<small class="item-note item-note--kitchen">Nota: Sin cebolla');
  });

  it('sin sección de notas en la plantilla, la nota de la orden se agrega al final', () => {
    const html = service.compose(kitchenDefinition([itemsSection()]), kitchenData(), 'dummy');
    expect(html).toContain('Nota de la orden');
    expect(html).toContain(`<div class="notes-body">${MULTILINE}</div>`);
    expect(html.indexOf('Nota de la orden')).toBeGreaterThan(html.indexOf('Hamburguesa'));
  });

  it('con la sección de notas apagada, la nota de la orden se agrega igual', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection(), notesSection({ enabled: false })]),
      kitchenData(),
      'dummy',
    );
    expect(html).toContain('Nota de la orden');
  });

  it('con `fields` configurados en la sección de notas, la comanda usa el bloque con rótulo y saltos', () => {
    const html = service.compose(
      kitchenDefinition([
        itemsSection(),
        notesSection({ fields: [{ id: 'f1', key: 'document.terms_and_conditions', label: 'Términos', enabled: true }] }),
      ]),
      kitchenData(),
      'dummy',
    );
    expect(html).toContain(`<div class="notes-body">${MULTILINE}</div>`);
  });

  it('con `fields` propios en la sección de notas, la comanda los respeta y agrega la nota de la orden una sola vez', () => {
    const html = service.compose(
      kitchenDefinition([
        itemsSection(),
        notesSection({
          fields: [
            { id: 'f_ref', key: 'document.reference', label: 'Referencia', enabled: true },
            { id: 'f_notes', key: 'document.notes', label: 'Notas', enabled: true },
          ],
        }),
      ]),
      kitchenData({ reference: 'MESA-7' }),
      'dummy',
    );
    expect(html).toContain('Referencia:</span> <span class="field-val">MESA-7</span>');
    expect(html).toContain(`<div class="notes-body">${MULTILINE}</div>`);
    expect(html.split('Salsa aparte').length - 1).toBe(2); // order note + item note
  });

  it('sin nota de la orden no agrega un bloque vacío', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection()]),
      kitchenData({ notes: null }),
      'dummy',
    );
    expect(html).not.toContain('Nota de la orden');
  });

  it('un documento que no es comanda respeta la plantilla (no fuerza notas)', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection({ show_notes: false })]),
      kitchenData({ is_kitchen_ticket: false }),
      'dummy',
    );
    expect(html).not.toContain('<small class="item-note');
    expect(html).not.toContain('Nota de la orden');
  });

  it('en un recibo de cliente la nota del ítem conserva saltos pero no cambia de tamaño ni peso', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection()]),
      kitchenData({ is_kitchen_ticket: false }),
      'dummy',
    );
    expect(html).toContain(`<small class="item-note">Nota: ${MULTILINE}`);
    expect(html).not.toContain('item-note--kitchen">');
  });

  it('escapa el HTML que venga dentro de una nota', () => {
    const html = service.compose(
      kitchenDefinition([itemsSection(), notesSection()]),
      kitchenData({ notes: '<b>x</b>' }, { notes: '<img src=x>' }),
      'dummy',
    );
    expect(html).not.toContain('<img src=x>');
    expect(html).not.toContain('<b>x</b>');
  });
});
