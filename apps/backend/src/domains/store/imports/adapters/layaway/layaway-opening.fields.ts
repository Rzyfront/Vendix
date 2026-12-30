import type { FieldSpec, FieldSpecType } from '../../contracts/imports-contract';
import { RECEIVABLES_OPENING_FIELDS } from '../accounting/receivables-opening.import-target';

/** Fields of the current layaway plans (odd/tasks/importador-universal.md §18.3, unit u6-10). */

const party = (key: string): FieldSpec => RECEIVABLES_OPENING_FIELDS.find((f) => f.key === key)!;
const field = (key: string, label: string, type: FieldSpecType, synonyms: string[], examples: string[], more: Partial<FieldSpec> = {}): FieldSpec => ({
  key, label, type, required: false, synonyms, examples, ...more,
});

export const LAYAWAY_OPENING_FIELDS: readonly FieldSpec[] = [
  field('plan_number', 'Número del plan', 'text', ['plan', 'no plan', 'numero plan', 'número plan', 'numero de plan', 'número de plan', 'numero del plan', 'número del plan', 'plan separe', 'no separe', 'numero separe', 'separe', 'separado', 'consecutivo', 'codigo plan', 'código plan'], ['PS-0012'], {
    max_length: 60,
    description: 'Las filas con el mismo número son un solo plan. Sin número, cada fila es un plan.',
  }),
  party('party_tax_id'),
  { ...party('party_name'), synonyms: ['cliente', 'nombre cliente', 'nombre del cliente', 'razon social', 'razón social', 'tercero', 'comprador', 'titular'] },
  field('product_sku', 'SKU del producto', 'text', ['sku', 'codigo', 'código', 'codigo producto', 'código producto', 'codigo del producto', 'código del producto', 'referencia', 'referencia producto'], ['TV-55'], { max_length: 100 }),
  field('product_name', 'Producto', 'text', ['producto', 'productos', 'articulo', 'artículo', 'nombre producto', 'nombre del producto', 'descripcion', 'descripción', 'detalle', 'item'], ['Televisor 55"'], { max_length: 255 }),
  field('quantity', 'Cantidad', 'number', ['cantidad', 'cant', 'unidades', 'cantidad apartada'], ['1'], { description: 'Sin cantidad se aparta una unidad.' }),
  field('unit_price', 'Precio unitario', 'money', ['precio', 'precio unitario', 'valor unitario', 'vr unitario', 'precio producto'], ['300.000']),
  field('total', 'Total del plan', 'money', ['total', 'total plan', 'total del plan', 'valor plan', 'valor del plan', 'valor total', 'total separe', 'precio total', 'valor'], ['300.000'], { required: true }),
  field('paid', 'Abonado', 'money', ['abonado', 'abono', 'abonos', 'total abonado', 'total abonos', 'valor abonado', 'pagado', 'total pagado', 'valor pagado', 'cuota inicial'], ['120.000'], { description: 'Todo lo que el cliente ya pagó. Si falta, se calcula con el saldo.' }),
  field('pending', 'Saldo del plan', 'money', ['saldo', 'saldo plan', 'saldo del plan', 'saldo pendiente', 'pendiente', 'valor pendiente', 'por pagar', 'resta', 'debe'], ['180.000'], { description: 'Lo que falta por pagar. Si falta, se calcula con lo abonado.' }),
  field('installment_number', 'Número de cuota', 'text', ['cuota', 'no cuota', 'numero cuota', 'número cuota', 'numero de cuota', 'número de cuota'], ['2'], { max_length: 20 }),
  field('installment_date', 'Fecha de la cuota', 'date', ['fecha cuota', 'fecha de la cuota', 'fecha de cuota', 'proxima cuota', 'próxima cuota', 'fecha proxima cuota', 'fecha próxima cuota', 'proximo pago', 'próximo pago', 'fecha limite', 'fecha límite', 'vencimiento', 'fecha vencimiento', 'fecha de vencimiento', 'vence'], ['2027-01-15'], {
    description: 'La de cada cuota que falta, o la de la próxima.',
  }),
  field('installment_amount', 'Valor de la cuota', 'money', ['valor cuota', 'valor de la cuota', 'valor de cuota', 'monto cuota', 'valor proxima cuota', 'valor próxima cuota'], ['60.000']),
  field('installment_paid', 'Abonado de la cuota', 'money', ['abonado cuota', 'abono cuota', 'pagado cuota', 'abonado de la cuota', 'pagado de la cuota'], ['20.000'], { description: 'Lo que ya se pagó de esa cuota: entra por lo que le falta.' }),
  field('installments_pending', 'Cuotas pendientes', 'number', ['cuotas pendientes', 'cuotas restantes', 'cuotas por pagar', 'numero de cuotas pendientes', 'número de cuotas pendientes'], ['3']),
  field('frequency', 'Frecuencia de pago', 'text', ['frecuencia', 'periodicidad', 'frecuencia de pago', 'forma de pago cuotas'], ['Mensual', 'Quincenal', 'Semanal'], { max_length: 40 }),
  field('start_date', 'Fecha del plan', 'date', ['fecha', 'fecha plan', 'fecha del plan', 'fecha inicio', 'fecha de inicio', 'fecha separe', 'fecha creacion', 'fecha creación'], ['2026-11-15']),
  field('status', 'Estado', 'text', ['estado', 'estado plan', 'estado del plan', 'status'], ['Vigente'], { max_length: 60, description: 'Un plan cancelado, anulado o entregado no se carga. Escríbelo en todas las filas del plan.' }),
];
