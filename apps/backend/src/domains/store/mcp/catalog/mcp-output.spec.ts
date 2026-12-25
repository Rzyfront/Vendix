import { MCP_MAX_CHARS } from '../mcp.constants';
import { cleanMcpData, HIDDEN, renderMcpData } from './mcp-output';

const hide = (value: unknown) => cleanMcpData(value, false);
const show = (value: unknown) => cleanMcpData(value, true);

describe('lo que recibe una IA externa', () => {
  it.each([
    'document_number', 'customer_tax_id', 'nit', 'phone', 'telefono', 'customer_phone',
    'email', 'customer_email', 'correo', 'address_line1', 'direccion', 'lat', 'longitud',
    'base_salary', 'net_pay', 'bank_account_number', 'account_holder', 'birthDate',
    'prepaid_medicine_monthly', 'payment_instructions', 'whatsapp_number', 'fiscal_address',
  ])('oculta %s salvo que la llave lo permita', (key) => {
    expect(hide({ [key]: 'dato' })).toEqual({ [key]: HIDDEN });
    expect(show({ [key]: 'dato' })).toEqual({ [key]: 'dato' });
  });

  it.each([
    'total', 'ingresos', 'stock_available', 'order_number', 'invoice_number', 'name', 'sku',
    'document_type', 'has_email', 'payment_method', 'platform', 'unit', 'units', 'created_at',
    'category', 'latest_order', 'average', 'percentage', 'planned_total', 'items_count',
  ])('deja ver %s', (key) => {
    expect(hide({ [key]: 'dato' })).toEqual({ [key]: 'dato' });
  });

  it.each([
    'password', 'api_key', 'technicalKey', 'clave_tecnica', 'software_pin', 'certificate',
    'access_token', 'public_token', 'webhook_secret', 'qr_data_url', 'public_url', 's3_key',
  ])('%s no sale nunca, ni con datos personales', (key) => {
    expect(show({ a: 1, [key]: 'x' })).toEqual({ a: 1 });
  });

  it('un certificado de retención es un documento, no una credencial', () => {
    expect(show({ withholding_certificate: { total: 1 } })).toEqual({
      withholding_certificate: { total: 1 },
    });
  });

  it('limpia contacto y documentos dentro de textos', () => {
    expect(
      hide('Ana · CC 1.020.345.678, cel 300 123 4567, ana@x.co, NIT 900123456-7'),
    ).toBe(`Ana · CC ${HIDDEN}, cel ${HIDDEN}, ${HIDDEN}, NIT ${HIDDEN}`);
  });

  it('no confunde dinero, fechas ni códigos de barras con un celular', () => {
    const value = {
      total: '3120000000.00',
      monto: 3001234567,
      fecha: '2026-12-25T10:00:00.000Z',
      barcode: '7701234567890',
    };
    expect(hide(value)).toEqual(value);
  });

  it('quita llaves, sesiones y enlaces firmados de cualquier texto', () => {
    const text = `vdx_live_ab12cd_${'x'.repeat(43)} eyJhbGciOi.eyJzdWIiOi.abc https://b.s3.amazonaws.com/f.pdf?X-Amz-Signature=abc`;
    expect(show(text)).toBe('[retirado] [retirado] [retirado]');
  });

  it('respeta fechas y decimales', () => {
    const decimal = { toJSON: () => '10.50' };
    expect(hide({ a: new Date('2026-01-01T00:00:00Z'), b: decimal })).toEqual({
      a: '2026-01-01T00:00:00.000Z',
      b: '10.50',
    });
  });

  it('entrega máximo 100 filas y dice desde dónde seguir', () => {
    const rows = Array.from({ length: 250 }, (_, id) => ({ id }));
    const first = JSON.parse(renderMcpData({ total: 250, rows }, { personalData: false })!);
    expect(first.datos).toMatchObject({ total: 250 });
    expect(first.datos.rows).toHaveLength(100);
    expect(first.filas).toEqual({ desde: 0, mostradas: 100, total: 250, siguiente: 100 });
    const last = JSON.parse(
      renderMcpData({ total: 250, rows }, { personalData: false, desde: 200 })!,
    );
    expect(last.datos.rows).toHaveLength(50);
    expect(last.filas.siguiente).toBeUndefined();
  });

  it('nunca pasa del tope de tamaño', () => {
    const rows = Array.from({ length: 100 }, (_, id) => ({ id, nota: 'x'.repeat(2000) }));
    const text = renderMcpData({ rows }, { personalData: false })!;
    expect(text.length).toBeLessThanOrEqual(MCP_MAX_CHARS);
    expect(JSON.parse(text).filas.siguiente).toBeGreaterThan(0);
    expect(
      renderMcpData({ texto: 'x'.repeat(MCP_MAX_CHARS) }, { personalData: false }),
    ).toBeNull();
  });
});
