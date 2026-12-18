/**
 * QUI-1199 (S7, D11, D12, E-C4) · Catálogo único de variables y su validación.
 *
 * Historia: como dueño de una tienda en Configuración → Plantillas, al escribir
 * a mano `{{orden.numero_malo}}` veo «La variable «orden.numero_malo» no existe
 * para este formato» y no puedo guardar hasta corregirla; las variables del
 * panel siempre son válidas.
 */
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import type { PrintTokenDefinition } from '../../print-formats/interfaces/print-format.interface';
import {
  buildEmailVariableCatalog,
  buildWhatsappVariableCatalog,
  catalogKeys,
} from './message-variables.catalog';
import { buildPrintSampleData, buildPrintVariableCatalog, projectPrintSampleToFormat } from './print-variables.catalog';
import { TemplateVariablesCatalogService } from './template-variables-catalog.service';
import { TemplateVariablesController } from './template-variables.controller';
import {
  assertTemplateVariablesValid,
  findInvalidEmailVariables,
  findInvalidPrintDefinitionVariables,
  findInvalidPrintVariables,
  findInvalidWhatsappBindings,
  markLegacyIssues,
  MAX_REPORTED_ISSUES,
  NESTED_EACH_MESSAGE,
  STRAY_ELSE_MESSAGE,
  NESTED_IF_MESSAGE,
  outOfScopeVariableMessage,
  strayCloseMessage,
  unclosedBlockMessage,
  UNTERMINATED_TAG_MESSAGE,
} from './template-variables.validator';
import { PrintTemplateCompilerService } from '../../print-formats/services/print-template-compiler.service';
import type { TemplateVariable, TemplateVariableCatalog } from './template-variables.types';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { TEMPLATE_VALIDATION_TEXTS_MAX_LENGTH, ValidateTemplateVariablesDto } from './template-variables.dto';

const POS_TOKENS: PrintTokenDefinition[] = [
  { token: '{{document.number}}', path: 'document.number', description: 'Número de ticket u orden', example: 'POS-1002' },
  { token: '{{custom_variables.courier_name}}', path: 'custom_variables.courier_name', description: 'Domiciliario', example: 'Juan' },
  { token: '{{items[].dispatched_qty}}', path: 'items[].dispatched_qty', description: 'Cantidad despachada', example: '2' },
];

function find(catalog: TemplateVariableCatalog, key: string, collection?: string): TemplateVariable | undefined {
  return catalog.groups
    .flatMap((group) => group.variables)
    .find((variable) => variable.key === key && variable.collection === collection);
}

describe('Catálogo de variables de impresión (D12: la variable es la ruta real)', () => {
  const catalog = buildPrintVariableCatalog('pos_sale_ticket', POS_TOKENS);

  it('agrupa en Tienda, Cliente, Orden, Productos, Pago, Factura y Datos del formato, en ese orden', () => {
    expect(catalog.channel).toBe('print');
    expect(catalog.format_type).toBe('pos_sale_ticket');
    expect(catalog.groups.map((group) => group.label)).toEqual([
      'Tienda',
      'Cliente',
      'Orden',
      'Productos',
      'Pago',
      'Factura',
      'Datos del formato',
    ]);
  });

  it('una variable del provider que ya está en el modelo toma su texto y ejemplo, sin duplicarse', () => {
    const number = catalog.groups.flatMap((g) => g.variables).filter((v) => v.key === 'document.number');
    expect(number).toHaveLength(1);
    expect(number[0]).toMatchObject({ group: 'order', label: 'Número de ticket u orden', sample: 'POS-1002', kind: 'value' });
  });

  it('las variables propias del formato van en «Datos del formato» y los campos de fila quedan dentro de su lista', () => {
    expect(find(catalog, 'custom_variables.courier_name')).toMatchObject({ group: 'format', label: 'Domiciliario' });
    // A row field of the provider goes in its list (in a format whose print fills it).
    const dispatch = buildPrintVariableCatalog('dispatch_ticket', POS_TOKENS);
    expect(find(dispatch, 'dispatched_qty', 'items')).toMatchObject({ group: 'products', label: 'Cantidad despachada' });
    expect(find(catalog, 'items')).toMatchObject({ kind: 'list' });
    expect(find(catalog, 'product_name', 'items')).toBeDefined();
    expect(find(catalog, 'tax_formatted', 'taxes')).toBeDefined();
  });

  it('incluye el número de mesa y la leyenda no fiscal del ticket', () => {
    expect(find(catalog, 'document.table_number')?.label).toBe('Número de mesa');
    expect(find(catalog, 'document.non_fiscal_disclaimer')).toBeDefined();
  });

  it('el proveedor solo aparece en la orden de compra', () => {
    expect(find(catalog, 'supplier.name')).toBeUndefined();
    expect(find(buildPrintVariableCatalog('purchase_order'), 'supplier.name')?.group).toBe('supplier');
  });

  it('la planilla de ruta expone sus paradas como lista', () => {
    const route = buildPrintVariableCatalog('dispatch_route', [
      { token: '{{custom_variables.stops[].customer}}', path: 'custom_variables.stops[].customer', description: 'Cliente por parada', example: 'Cliente 1' },
    ]);
    expect(find(route, 'custom_variables.stops')).toMatchObject({ kind: 'list', group: 'format' });
    expect(find(route, 'customer', 'custom_variables.stops')).toMatchObject({ group: 'format', sample: 'Cliente 1' });
  });

  it('los datos de ejemplo salen del propio catálogo: valores anidados y dos filas por lista', () => {
    const data = buildPrintSampleData(catalog) as Record<string, any>;
    expect(data.store.name).toBe('Tienda Demo');
    expect(data.document.number).toBe('POS-1002');
    expect(data.items).toHaveLength(2);
    expect(data.items[1]).toMatchObject({ index: '2', product_name: 'Camiseta básica' });
    expect(data.taxes[0].tax_formatted).toBe('$12.773');
  });
});

describe('Validación de variables de impresión', () => {
  const catalog = buildPrintVariableCatalog('pos_sale_ticket', POS_TOKENS);
  const invalid = (text: string) => findInvalidPrintVariables(catalog, 'custom_template', text);

  it('acepta variables simples, con espacios, triples, ayudantes y condiciones', () => {
    expect(
      invalid(
        '{{store.name}} {{ customer.name }} {{money totals.grand_total}} ' +
          '{{#if document.table_number}}Mesa {{document.table_number}}{{else}}Sin mesa{{/if}} {{#if !customer.email}}-{{/if}}',
      ),
    ).toEqual([]);
  });

  it('r11 H1 · una condición de 100 000 espacios se revisa en tiempo lineal', () => {
    const started = Date.now();
    invalid('{{#if' + ' '.repeat(100_000) + 'x y}}A{{/if}}');
    expect(Date.now() - started).toBeLessThan(200);
    expect(invalid('{{#if ! store.name}}A{{/if}}{{#if  !store.name }}B{{/if}}')).toEqual([]);
  });

  it('r9 H3 · {{else}} fuera de un {{#if}} o repetido en el mismo {{#if}} se marca antes de guardar', () => {
    expect(invalid('{{#each items}}{{product_name}}{{else}}Sin productos{{/each}}').map((i) => i.message)).toEqual([
      STRAY_ELSE_MESSAGE,
    ]);
    expect(invalid('{{#if store.name}}A{{else}}B{{ else }}C{{/if}}').map((i) => i.message)).toEqual([
      STRAY_ELSE_MESSAGE,
    ]);
    expect(invalid('Hola {{else}}').map((i) => i.message)).toEqual([STRAY_ELSE_MESSAGE]);
    // An `{{#if}}` inside a list keeps its own `{{else}}`; each `{{#if}}` has one.
    expect(
      invalid('{{#each items}}{{#if product_name}}A{{else}}B{{/if}}{{/each}}{{#if store.name}}C{{else}}D{{/if}}'),
    ).toEqual([]);
  });

  it('H27 · rechaza {{#each}} dentro de {{#each}} y {{#if}} dentro de {{#if}} (el compilador no los anida)', () => {
    expect(invalid('{{#each items}}{{#each items}}{{product_name}}{{/each}}{{/each}}').map((i) => i.message)).toEqual([
      NESTED_EACH_MESSAGE,
    ]);
    expect(invalid('{{#if store.name}}{{#if customer.name}}x{{/if}}{{/if}}').map((i) => i.message)).toEqual([
      NESTED_IF_MESSAGE,
    ]);
  });

  it('r5 NIT · {{#if @index}} se rechaza (el compilador lo imprimiría literal); {{@index}} como texto sigue valiendo', () => {
    expect(invalid('{{#each items}}{{#if @index}}x{{/if}}{{/each}}').map((i) => i.key)).toEqual(['@index']);
    expect(invalid('{{#each items}}{{@index}} {{product_name}}{{/each}}')).toEqual([]);
  });

  it('H27 · un {{#if}} dentro de un {{#each}}, un {{#each}} dentro de un {{#if}} y bloques seguidos sí valen', () => {
    expect(invalid('{{#each items}}{{#if product_name}}{{product_name}}{{/if}}{{/each}}')).toEqual([]);
    expect(invalid('{{#if store.name}}{{#each items}}{{product_name}}{{/each}}{{/if}}')).toEqual([]);
    expect(invalid('{{#if store.name}}a{{/if}}{{#if customer.name}}b{{/if}}')).toEqual([]);
    expect(invalid('{{#each items}}{{#if product_name}}a{{/if}}{{#if quantity}}b{{/if}}{{/each}}')).toEqual([]);
  });

  it('r4 H1 · un {{#if}}/{{#each}} sin cerrar, un cierre que sobra o un {{ sin cerrar se marcan con su posición', () => {
    expect(invalid('Hola\n{{#if store.name}}x')).toEqual([
      expect.objectContaining({ key: '{{#if store.name}}', line: 2, column: 1, message: unclosedBlockMessage('if', '{{#if store.name}}') }),
    ]);
    expect(invalid('{{#each items}}{{product_name}}').map((i) => i.message)).toEqual([
      unclosedBlockMessage('each', '{{#each items}}'),
    ]);
    expect(invalid('{{#each items}}{{#if product_name}}a{{/each}}').map((i) => i.message)).toEqual([
      unclosedBlockMessage('if', '{{#if product_name}}'),
    ]);
    expect(invalid('a{{/if}}{{/each}}').map((i) => i.message)).toEqual([strayCloseMessage('if'), strayCloseMessage('each')]);
    expect(invalid('{{store.name}} y {{customer.name').map((i) => i.message)).toEqual([UNTERMINATED_TAG_MESSAGE]);
  });

  it('r4 H1 · lo que el validador acepta compila: el CSS con }} guarda e imprime; lo que rechaza no compilaría', () => {
    const compiler = new PrintTemplateCompilerService();
    const css = '<style>@media print{body{margin:0}}</style>{{store.name}}';
    expect(invalid(css)).toEqual([]);
    expect(compiler.validateSyntax(css)).toEqual({ valid: true, errors: [] });
    expect(compiler.compile(css, { store: { name: 'Tienda' } }).compiled).toBe('<style>@media print{body{margin:0}}</style>Tienda');
    for (const broken of ['{{#if store.name}}x', '{{#each items}}x', 'x{{/if}}', '{{store.name']) {
      expect(invalid(broken).length).toBeGreaterThan(0);
      expect(compiler.validateSyntax(broken).valid).toBe(false);
    }
  });

  it('marca la variable que no existe con su mensaje y su posición', () => {
    const issues = invalid('Ticket\n  {{orden.numero_malo}}');
    expect(issues).toEqual([
      {
        key: 'orden.numero_malo',
        field: 'custom_template',
        index: 9,
        line: 2,
        column: 3,
        message: 'La variable «orden.numero_malo» no existe para este formato.',
      },
    ]);
  });

  it('los campos de una fila solo valen dentro de su {{#each}}', () => {
    expect(
      invalid('{{#each items}}{{@number}}. {{product_name}} x{{this.quantity}} {{item.total_price_formatted}} {{store.name}}{{/each}}'),
    ).toEqual([]);
    expect(invalid('{{product_name}}').map((issue) => issue.key)).toEqual(['product_name']);
    expect(invalid('{{#each items}}{{rate}}{{/each}}').map((issue) => issue.key)).toEqual(['rate']);
    expect(invalid('{{#each taxes}}{{name}} {{tax_formatted}}{{/each}}')).toEqual([]);
  });

  it('las listas anidadas de una fila y las listas propias del formato aceptan sus campos', () => {
    // H27: the compiler does not nest `{{#each}}`, so a list inside a row's list is rejected on save.
    expect(invalid('{{#each items}}{{#each addons}}{{this}}{{/each}}{{/each}}').map((issue) => issue.message)).toEqual([
      NESTED_EACH_MESSAGE,
    ]);
    const route = buildPrintVariableCatalog('dispatch_route');
    expect(
      findInvalidPrintVariables(route, 'custom_template', '{{#each custom_variables.stops}}{{dispatch_number}} {{customer}}{{/each}}'),
    ).toEqual([]);
    // r6 H7 · the rows of a catalogued list accept only their real fields.
    expect(
      findInvalidPrintVariables(route, 'custom_template', '{{#each custom_variables.stops}}{{order_number}}{{/each}}').map((i) => i.key),
    ).toEqual(['order_number']);
  });

  it('D33 + r1 H13: acepta los datos libres que SU provider llena (custom_variables.*) y rechaza el resto', () => {
    const cash = buildPrintVariableCatalog('cash_session_close', [
      { token: '{{custom_variables.cash_report.cash.expected}}', path: 'custom_variables.cash_report.cash.expected', description: 'Efectivo esperado', example: '900.000' },
    ]);
    expect(
      findInvalidPrintVariables(cash, 'custom_template', '{{custom_variables.cash_report.cash.expected}} {{document.number}}'),
    ).toEqual([]);
    // The cash close prints no product rows (r6 H1); a ticket does.
    expect(findInvalidPrintVariables(cash, 'custom_template', '{{items.length}}').map((issue) => issue.key)).toEqual(['items.length']);
    expect(invalid('{{items.length}}')).toEqual([]);
    expect(invalid('{{custom_variables}}').map((issue) => issue.key)).toEqual(['custom_variables']);
    // A typo or a root another format fills prints empty: it is rejected on save.
    expect(invalid('{{custom_variables.courer_name}}').map((issue) => issue.key)).toEqual(['custom_variables.courer_name']);
    expect(invalid('{{custom_variables.cash_report.cash.expected}}').map((issue) => issue.key)).toEqual([
      'custom_variables.cash_report.cash.expected',
    ]);
    expect(invalid('{{custom_variables.courier_name}} {{custom_variables.refunds.totals.refunded_amount_formatted}}')).toEqual([]);
  });

  it('r6 H7 (D140): custom_variables se valida por la ruta completa y el panel lista las rutas reales', () => {
    // A typo below a known root prints empty: it is marked before saving.
    expect(invalid('{{custom_variables.refunds.totals.refunded_amount_formateddd}}').map((issue) => issue.key)).toEqual([
      'custom_variables.refunds.totals.refunded_amount_formateddd',
    ]);
    // Real paths the POS ticket fills are offered and valid.
    const pos = buildPrintVariableCatalog('pos_sale_ticket');
    expect(find(pos, 'custom_variables.credit.balance_formatted')).toMatchObject({ group: 'format', label: 'Saldo pendiente' });
    expect(find(pos, 'amount_formatted', 'custom_variables.credit.pending_installments')).toBeDefined();
    expect(
      findInvalidPrintVariables(
        pos,
        'custom_template',
        '{{#if custom_variables.credit}}{{custom_variables.credit.balance_formatted}}{{/if}}' +
          '{{#each custom_variables.credit.pending_installments}}{{number}} {{amount_formatted}}{{/each}}',
      ),
    ).toEqual([]);
    // An object prints nothing useful: it is a condition, not a value.
    expect(findInvalidPrintVariables(pos, 'custom_template', '{{custom_variables.credit}}').map((issue) => issue.key)).toEqual([
      'custom_variables.credit',
    ]);
    expect(
      findInvalidPrintVariables(pos, 'custom_template', '{{#each custom_variables.credit.payments}}{{saldo}}{{/each}}').map(
        (issue) => issue.key,
      ),
    ).toEqual(['saldo']);
    // The cash close report stays open below its root (its section draws it).
    expect(
      findInvalidPrintVariables(
        buildPrintVariableCatalog('cash_session_close', [
          { token: '{{custom_variables.cash_report.cash.expected}}', path: 'custom_variables.cash_report.cash.expected', description: 'Efectivo esperado', example: '900.000' },
        ]),
        'custom_template',
        '{{custom_variables.cash_report.sales.grand_total}}',
      ),
    ).toEqual([]);
  });

  it('r1 H13 (D96): cada formato ofrece solo los bloques que su provider llena', () => {
    const keys = (formatType: string) =>
      buildPrintVariableCatalog(formatType)
        .groups.flatMap((group) => group.variables)
        .map((variable) => variable.key);
    const has = (formatType: string, prefix: string) => keys(formatType).some((key) => key.startsWith(prefix));

    expect(has('cash_session_close', 'customer.')).toBe(false);
    expect(has('kitchen_ticket', 'customer.')).toBe(false);
    expect(has('pos_sale_ticket', 'customer.')).toBe(true);
    expect(has('pos_sale_ticket', 'fiscal.')).toBe(false);
    expect(has('fiscal_electronic_invoice', 'fiscal.')).toBe(true);
    expect(has('purchase_order', 'supplier.')).toBe(true);
    expect(has('quotation', 'supplier.')).toBe(false);
    for (const formatType of Object.keys({ pos_sale_ticket: 1, fiscal_electronic_invoice: 1, cash_session_close: 1 })) {
      expect(has(formatType, 'organization.')).toBe(false);
    }
    expect(findInvalidPrintVariables(buildPrintVariableCatalog('cash_session_close'), 'custom_template', '{{customer.name}}')).toEqual([
      expect.objectContaining({ key: 'customer.name' }),
    ]);
  });

  it('r6 H1 (D139): cada formato ofrece solo los datos de tienda, documento, totales y filas que su impresión real llena', () => {
    const keys = (formatType: string) =>
      new Set(
        buildPrintVariableCatalog(formatType)
          .groups.flatMap((group) => group.variables)
          .map((variable) => (variable.collection ? `${variable.collection}[].${variable.key}` : variable.key)),
      );
    const kitchen = keys('kitchen_ticket');
    // The kitchen ticket prints no store, no totals and no prices.
    for (const key of ['store.name', 'store.logo_url', 'store.tax_id', 'totals.grand_total_formatted', 'items[].unit_price_formatted', 'taxes']) {
      expect({ key, offered: kitchen.has(key) }).toEqual({ key, offered: false });
    }
    for (const key of ['document.table_number', 'document.daily_number', 'items[].product_name', 'items[].modifiers']) {
      expect({ key, offered: kitchen.has(key) }).toEqual({ key, offered: true });
    }
    // Same model field, filled by one print and not by the other.
    expect(keys('pos_sale_ticket').has('document.cashier_name')).toBe(false);
    expect(keys('pos_sale_ticket').has('document.seller_name')).toBe(true);
    expect(keys('pos_electronic_invoice').has('document.cashier_name')).toBe(true);
    expect(keys('dispatch_note').has('store.logo_url')).toBe(false);
    expect(keys('quotation').has('store.logo_url')).toBe(true);
    expect([...keys('withholding_practiced')].filter((key) => key.startsWith('store.'))).toEqual([]);
    expect([...keys('transfer_note')].filter((key) => key.startsWith('store.'))).toEqual(['store.name']);
    // The save rejects what would print empty.
    expect(
      findInvalidPrintVariables(buildPrintVariableCatalog('kitchen_ticket'), 'custom_template', '{{store.name}} {{document.table_number}}').map(
        (issue) => issue.key,
      ),
    ).toEqual(['store.name']);
  });

  it('r6 H1 (D139): la muestra de la vista previa tiene la forma de la impresión real', () => {
    const sample = {
      store: { name: 'Tienda Demo', tax_id: '900', logo_url: 'https://logo', state_province: 'Cundinamarca' },
      document: { id: 1, number: 'K-1', cashier_name: 'Ana', table_number: '4', is_kitchen_ticket: true },
      totals: { grand_total: 0 },
    };
    expect(projectPrintSampleToFormat('kitchen_ticket', sample)).toEqual({
      store: { name: '', tax_id: '' },
      document: { id: 1, number: 'K-1', table_number: '4', is_kitchen_ticket: true },
      totals: { grand_total: 0 },
    });
    expect(projectPrintSampleToFormat('quotation', sample).store).toEqual({ name: 'Tienda Demo', tax_id: '900', logo_url: 'https://logo' });
    expect(projectPrintSampleToFormat('formato_desconocido', sample)).toBe(sample);
  });

  it('r1 H14 (D96): {{{ }}} y {{raw }} solo con rutas de HTML seguro; el resto es TEMPLATE_VARIABLE_INVALID_001', () => {
    const fiscal = buildPrintVariableCatalog('fiscal_electronic_invoice');
    const check = (text: string) => findInvalidPrintVariables(fiscal, 'custom_template', text);

    expect(check('{{{fiscal.qr_code_png_base64}}} {{raw fiscal.qr_code_png_base64}}')).toEqual([]);

    const triple = check('{{{customer.name}}}');
    expect(triple).toEqual([
      expect.objectContaining({
        key: 'customer.name',
        message: 'La variable «customer.name» no se puede imprimir sin escapar: escríbela como {{customer.name}}.',
      }),
    ]);
    expect(check('{{raw customer.name}}').map((issue) => issue.key)).toEqual(['customer.name']);
    // An unknown path is reported once, as unknown.
    expect(check('{{{orden.mala}}}').map((issue) => issue.message)).toEqual([
      'La variable «orden.mala» no existe para este formato.',
    ]);

    let error: any;
    try {
      assertTemplateVariablesValid(triple);
    } catch (caught) {
      error = caught;
    }
    expect(error?.errorCode).toBe('TEMPLATE_VARIABLE_INVALID_001');
  });

  it('una lista inexistente o una etiqueta mal formada también se marcan', () => {
    expect(invalid('{{#each productos}}{{nombre}}{{/each}}').map((issue) => issue.key)).toEqual(['productos', 'nombre']);
    const [malformed] = invalid('Total {{customer.name|Cliente}}');
    expect(malformed.key).toBe('{{customer.name|Cliente}}');
    expect(malformed.message).toContain('no es una variable válida');
  });

  it('revisa la plantilla personalizada y el contenido libre de cada sección', () => {
    const issues = findInvalidPrintDefinitionVariables(catalog, {
      custom_template: '{{store.nombre}}',
      sections: [{ id: 'a' }, { id: 'b', custom_content: '<b>{{cliente}}</b>' }],
    });
    expect(issues.map(({ field, key }) => ({ field, key }))).toEqual([
      { field: 'custom_template', key: 'store.nombre' },
      { field: 'sections[1].custom_content', key: 'cliente' },
    ]);
    expect(findInvalidPrintDefinitionVariables(catalog, null)).toEqual([]);
  });
});

describe('Catálogo de correo y WhatsApp (misma fuente que su render)', () => {
  it('correo: todas las variables del catálogo de QUI-1131, con texto alternativo y descripción', () => {
    const catalog = buildEmailVariableCatalog();
    expect(catalog.channel).toBe('email');
    expect(catalog.groups.map((group) => group.label)).toEqual([
      'Cliente',
      'Orden',
      'Pago',
      'Producto',
      'Reserva',
      'Estadía (hotel)',
      'Promoción',
      'Tienda',
      'Otros',
    ]);
    expect(find(catalog, 'customer.first_name')).toMatchObject({
      label: 'Nombre',
      sample: 'María',
      fallback: 'cliente',
      description: 'Nombre. Si falta el dato se envía «cliente».',
    });
  });

  it('E-C4: marca las variables que solo llena una campaña o un registro concreto', () => {
    const catalog = buildEmailVariableCatalog();
    expect(find(catalog, 'customer.segment')?.requires_context).toBe('campaign');
    expect(find(catalog, 'promotion.code')?.requires_context).toBe('campaign');
    expect(find(catalog, 'promotion.code')?.description).toContain('Solo se llena en campañas');
    expect(find(catalog, 'order.number')?.requires_context).toBe('order');
    expect(find(catalog, 'customer.first_name')?.requires_context).toBeUndefined();
  });

  it('un uso deja solo los grupos que ese envío llena, igual en correo y WhatsApp', () => {
    const groups = (catalog: TemplateVariableCatalog) => catalog.groups.map((group) => group.key);
    expect(groups(buildEmailVariableCatalog('campaign'))).toEqual(['customer', 'promotion', 'store', 'extra']);
    expect(groups(buildWhatsappVariableCatalog('campaign'))).toEqual(['customer', 'promotion', 'store', 'extra']);
    expect(buildWhatsappVariableCatalog('order_event').scope).toBe('order_event');
  });

  it('r4 H13 · el pago de la orden va en su grupo «Pago», con las mismas claves y solo donde se llena la orden', () => {
    for (const catalog of [buildEmailVariableCatalog(), buildWhatsappVariableCatalog()]) {
      const payment = catalog.groups.find((group) => group.key === 'payment')!;
      expect(payment.label).toBe('Pago');
      expect(payment.variables.map((variable) => variable.key)).toEqual(['order.payment_method', 'order.balance_due']);
      expect(payment.variables.every((variable) => variable.requires_context === 'order')).toBe(true);
      const order = catalog.groups.find((group) => group.key === 'order')!;
      expect(order.variables.some((variable) => variable.key === 'order.payment_method')).toBe(false);
    }
    const groups = (catalog: TemplateVariableCatalog) => catalog.groups.map((group) => group.key);
    expect(groups(buildWhatsappVariableCatalog('order_event'))).toContain('payment');
    expect(groups(buildEmailVariableCatalog('campaign'))).not.toContain('payment');
  });

  it('WhatsApp publica las mismas claves que su contrato compartido', () => {
    const keys = catalogKeys(buildWhatsappVariableCatalog());
    expect(keys.has('product.quantity')).toBe(true);
    expect(keys.size).toBe(68);
  });
});

describe('Validación de correo y WhatsApp', () => {
  it('correo: acepta {{grupo.dato}} y {{grupo.dato|alternativo}} sin importar mayúsculas', () => {
    expect(
      findInvalidEmailVariables([
        { field: 'subject', text: 'Hola {{customer.first_name|amigo}}' },
        { field: 'body_html', text: '<p>{{ ORDER.NUMBER }}</p>' },
        { field: 'body_text', text: null },
      ]),
    ).toEqual([]);
  });

  it('r4 H13 · con el uso conocido, una variable que ese uso no llena se marca (correo y WhatsApp)', () => {
    const [email] = findInvalidEmailVariables([{ field: 'subject', text: 'Pedido {{order.number}} de {{customer.first_name}}' }], 'campaign');
    expect(email).toEqual(expect.objectContaining({ key: 'order.number', message: outOfScopeVariableMessage('order.number') }));
    expect(findInvalidEmailVariables([{ field: 'subject', text: '{{order.number}}' }])).toEqual([]);
    expect(findInvalidEmailVariables([{ field: 'subject', text: '{{order.number}}' }], 'order_event')).toEqual([]);

    const [wa] = findInvalidWhatsappBindings([{ field: 'body.1', token: 'order.number' }], 'campaign');
    expect(wa.message).toBe(outOfScopeVariableMessage('order.number'));
    expect(findInvalidWhatsappBindings([{ field: 'body.1', token: 'customer.first_name' }], 'campaign')).toEqual([]);
  });

  it('E-C1: una variable mal escrita se marca con su campo y posición (antes salía vacía)', () => {
    const issues = findInvalidEmailVariables([{ field: 'body_html', text: '<p>\n{{customer.nombre}}</p>' }]);
    expect(issues).toEqual([
      {
        key: 'customer.nombre',
        field: 'body_html',
        index: 4,
        line: 2,
        column: 1,
        message: 'La variable «customer.nombre» no existe para las plantillas de correo.',
      },
    ]);
  });

  it('correo: una etiqueta mal cerrada o con espacios en la clave también se marca', () => {
    const issues = findInvalidEmailVariables([{ field: 'subject', text: 'Hola {{customer first}} y {{store.name' }]);
    expect(issues.map((issue) => issue.message)).toEqual([
      expect.stringContaining('está mal escrita'),
      expect.stringContaining('está mal escrita'),
    ]);
  });

  it('WhatsApp: el texto fijo y el formato heredado valen; un dato fuera del catálogo no', () => {
    expect(
      findInvalidWhatsappBindings([
        { field: 'variable_bindings.body.0', token: '' },
        { field: 'variable_bindings.body.1', token: '{first_name}' },
        { field: 'variable_bindings.header', token: 'store.name' },
      ]),
    ).toEqual([]);
    expect(findInvalidWhatsappBindings([{ field: 'variable_bindings.body.0', token: 'customer.password' }])).toEqual([
      expect.objectContaining({
        key: 'customer.password',
        field: 'variable_bindings.body.0',
        message: 'La variable «customer.password» no existe para las plantillas de WhatsApp.',
      }),
    ]);
  });
});

describe('assertTemplateVariablesValid (D11: 422 con la lista)', () => {
  const catalog = buildPrintVariableCatalog('quotation');

  it('sin problemas no lanza', () => {
    expect(() => assertTemplateVariablesValid([])).not.toThrow();
  });

  it('una sola variable: 422 TEMPLATE_VARIABLE_INVALID_001 con su mensaje', () => {
    const issues = findInvalidPrintVariables(catalog, 'custom_template', '{{orden.numero_malo}}');
    let error: any;
    try {
      assertTemplateVariablesValid(issues);
    } catch (caught) {
      error = caught;
    }
    expect(error?.errorCode).toBe('TEMPLATE_VARIABLE_INVALID_001');
    expect(error.getStatus()).toBe(422);
    expect(error.getResponse()).toMatchObject({
      message: 'La variable «orden.numero_malo» no existe para este formato.',
      details: { issues },
    });
  });

  it('H10 · una variable heredada (ya en lo guardado) no bloquea; una nueva sí', () => {
    const found = findInvalidPrintVariables(catalog, 'custom_template', '{{a.b}} {{c.d}}');
    const baseline = findInvalidPrintVariables(catalog, 'custom_template', '{{a.b}}');
    const marked = markLegacyIssues(found, baseline);
    expect(marked.map((i) => [i.key, i.legacy ?? false])).toEqual([
      ['a.b', true],
      ['c.d', false],
    ]);
    expect(() => assertTemplateVariablesValid(marked)).toThrow('La variable «c.d» no existe');
    expect(() => assertTemplateVariablesValid(markLegacyIssues(baseline, baseline))).not.toThrow();
  });

  it('r9 H12 · cuando no todo son variables inexistentes, el 422 cuenta problemas y dice el primero', () => {
    const issues = findInvalidPrintVariables(catalog, 'custom_template', '{{#if a.b}}x {{/each}}');
    expect(issues.length).toBe(3);
    expect(() => assertTemplateVariablesValid(issues)).toThrow(
      `Hay 3 problemas en las variables. El primero: ${issues[0].message} Corrígelos antes de guardar.`,
    );
  });

  it('varias variables: un mensaje con todas, sin repetir', () => {
    const issues = findInvalidPrintVariables(catalog, 'custom_template', '{{a.b}} {{c.d}} {{a.b}}');
    expect(() => assertTemplateVariablesValid(issues)).toThrow(
      'Hay 2 variables que no existen: a.b, c.d. Corrígelas antes de guardar.',
    );
  });
});

/**
 * r7 H1 · Historia: como plataforma, cuando alguien manda a validar un texto
 * enorme lleno de etiquetas, la respuesta llega en un tiempo acotado y con una
 * lista corta, sin congelar el servidor para las demás tiendas.
 */
describe('r7 H1 · validación acotada en tiempo y en tamaño de respuesta', () => {
  const catalog = buildPrintVariableCatalog('quotation');
  const HUGE = '{{a}}'.repeat(512_000 / 5);

  it('impresión: 512 KB de {{a}} se validan en tiempo lineal (antes ~8 s)', () => {
    const started = Date.now();
    const issues = findInvalidPrintVariables(catalog, 'custom_template', HUGE);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(issues).toHaveLength(512_000 / 5);
  });

  it('correo: 512 KB de {{a}} y de «{{» sin cerrar se validan en tiempo lineal', () => {
    const started = Date.now();
    expect(findInvalidEmailVariables([{ field: 'body_html', text: HUGE }])).toHaveLength(512_000 / 5);
    expect(findInvalidEmailVariables([{ field: 'body_html', text: '{{'.repeat(256_000) }]).length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('la línea y la columna siguen siendo exactas', () => {
    const text = 'Hola\n\n  {{x.y}}\nfin {{z.w}}';
    expect(findInvalidPrintVariables(catalog, 'custom_template', text).map(({ key, line, column }) => [key, line, column])).toEqual([
      ['x.y', 3, 3],
      ['z.w', 4, 5],
    ]);
    expect(findInvalidEmailVariables([{ field: 'subject', text }]).map(({ line, column }) => [line, column])).toEqual([
      [3, 3],
      [4, 5],
    ]);
  });

  it(`validar devuelve como máximo ${MAX_REPORTED_ISSUES} problemas, primero los que bloquean, y el total`, () => {
    const service = new TemplateVariablesCatalogService({ getVariableCatalog: () => catalog } as never);
    const legacy = '{{viejo.dato}}'.repeat(80);
    const result = service.validate({
      channel: 'print',
      format_type: 'quotation',
      definition: { custom_template: `${legacy}{{nuevo.dato}}` },
      baseline: { definition: { custom_template: legacy } },
    });
    expect(result.valid).toBe(false);
    expect(result.issues_total).toBe(81);
    expect(result.issues).toHaveLength(MAX_REPORTED_ISSUES);
    expect(result.issues[0]).toMatchObject({ key: 'nuevo.dato' });
    expect(result.issues[0].legacy).toBeUndefined();
  });

  it('el 422 nombra diez variables y resume el resto; su detalle viene recortado', () => {
    const text = Array.from({ length: 70 }, (_, i) => `{{malo.v${i}}}`).join(' ');
    let error: any;
    try {
      assertTemplateVariablesValid(findInvalidPrintVariables(catalog, 'custom_template', text));
    } catch (caught) {
      error = caught;
    }
    const names = Array.from({ length: 10 }, (_, i) => `malo.v${i}`).join(', ');
    expect(error.getResponse().message).toBe(`Hay 70 variables que no existen: ${names} y 60 más. Corrígelas antes de guardar.`);
    expect(error.getResponse().details.issues).toHaveLength(MAX_REPORTED_ISSUES);
    expect(error.getResponse().details.issues_total).toBe(70);
  });

  it('el DTO rechaza textos que en conjunto superan el tope, aunque cada uno quepa', () => {
    const big = 'x'.repeat(TEMPLATE_VALIDATION_TEXTS_MAX_LENGTH / 2);
    const tooMuch = plainToInstance(ValidateTemplateVariablesDto, {
      channel: 'email',
      texts: [0, 1, 2].map((i) => ({ field: `f${i}`, text: big.slice(0, 500_000) })),
    });
    expect(validateSync(tooMuch).map((error) => error.property)).toEqual(['texts']);
    const oneEmail = plainToInstance(ValidateTemplateVariablesDto, {
      channel: 'email',
      texts: [
        { field: 'subject', text: 'Hola' },
        { field: 'body_html', text: big.slice(0, 500_000) },
        { field: 'body_text', text: big.slice(0, 500_000) },
      ],
    });
    expect(validateSync(oneEmail)).toEqual([]);
  });
});

describe('TemplateVariablesCatalogService y su controlador', () => {
  const printFormats = {
    getVariableCatalog: jest.fn((formatType: string) => buildPrintVariableCatalog(formatType, POS_TOKENS)),
  };
  const service = new TemplateVariablesCatalogService(printFormats as never);

  it('entrega el catálogo de cada canal; impresión lo pide al servicio de formatos', () => {
    expect(service.getCatalog({ channel: 'print', format_type: 'pos_sale_ticket' }).format_type).toBe('pos_sale_ticket');
    expect(printFormats.getVariableCatalog).toHaveBeenCalledWith('pos_sale_ticket');
    expect(service.getCatalog({ channel: 'email', scope: 'campaign' }).scope).toBe('campaign');
    expect(service.getCatalog({ channel: 'whatsapp' }).channel).toBe('whatsapp');
  });

  it('valida sin lanzar: devuelve valid e issues por canal', () => {
    expect(
      service.validate({
        channel: 'print',
        format_type: 'pos_sale_ticket',
        definition: { custom_template: '{{store.name}}' },
        texts: [{ field: 'sections[0].custom_content', text: '{{orden.numero_malo}}' }],
      }),
    ).toMatchObject({ valid: false, issues: [{ key: 'orden.numero_malo', field: 'sections[0].custom_content' }] });
    expect(service.validate({ channel: 'email', texts: [{ field: 'subject', text: '{{store.name}}' }] })).toEqual({
      valid: true,
      issues: [],
      issues_total: 0,
    });
    expect(
      service.validate({ channel: 'whatsapp', bindings: [{ field: 'variable_bindings.header', token: 'x.y' }] }).valid,
    ).toBe(false);
  });

  it('H10 · con baseline: lo heredado vuelve con legacy y valid solo mira lo nuevo', () => {
    const base = { channel: 'print' as const, format_type: 'pos_sale_ticket' as const };
    const legacyOnly = service.validate({
      ...base,
      definition: { custom_template: '{{orden.vieja}}' },
      baseline: { definition: { custom_template: '{{orden.vieja}}' } },
    });
    expect(legacyOnly.valid).toBe(true);
    expect(legacyOnly.issues).toMatchObject([{ key: 'orden.vieja', legacy: true }]);

    const withNew = service.validate({
      ...base,
      definition: { custom_template: '{{orden.vieja}} {{orden.nueva}}' },
      baseline: { definition: { custom_template: '{{orden.vieja}}' } },
    });
    expect(withNew.valid).toBe(false);
    expect(withNew.issues.map((i) => [i.key, i.legacy ?? false])).toEqual([
      ['orden.vieja', true],
      ['orden.nueva', false],
    ]);

    expect(
      service.validate({
        channel: 'whatsapp',
        bindings: [{ field: 'variable_bindings.body.0', token: 'x.y' }],
        baseline: { bindings: [{ field: 'variable_bindings.body.2', token: 'x.y' }] },
      }),
    ).toMatchObject({ valid: true, issues: [{ key: 'x.y', legacy: true }] });
    expect(
      service.validate({
        channel: 'email',
        texts: [{ field: 'subject', text: '{{no.existe}}' }],
        baseline: { texts: [{ field: 'subject', text: '{{store.name}}' }] },
      }).valid,
    ).toBe(false);
  });

  it('D3: se lee con el permiso nuevo o con el permiso de cualquier canal (nadie pierde acceso); gestionar también da lectura (r6 H10)', () => {
    const expected = [
      'store:templates:read',
      'store:templates:manage',
      'store:settings:read',
      'store:email_templates:read',
      'store:social_sales:read',
      'store:settings:update',
      'store:email_templates:write',
      'store:social_sales:manage',
      'invoicing:read',
      'store:crm_campaigns:send',
    ];
    const proto = TemplateVariablesController.prototype;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.getCatalog)).toEqual(expected);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.validate)).toEqual(expected);
  });
});
