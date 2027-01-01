import { ajustes, leido, op, type Campos, type Seccion } from '../mcp-config.types';
import { leerRuta } from '../mcp-config.text';

const BODEGA: Campos = {
  name: 'Nombre',
  code: 'Código',
  type: 'Tipo',
  is_active: 'Activa',
  'address.address_line_1': leido('Dirección', 'addresses.address_line1'),
  'address.address_line_2': leido('Complemento', 'addresses.address_line2'),
  'address.city': leido('Ciudad', 'addresses.city'),
  'address.state': leido('Departamento', 'addresses.state_province'),
  'address.postal_code': leido('Código postal', 'addresses.postal_code'),
  'address.country': leido('País', 'addresses.country_code'),
};

const PROVEEDOR: Campos = {
  name: 'Nombre',
  code: 'Código',
  contact_person: 'Contacto',
  email: 'Correo',
  phone: 'Teléfono',
  mobile: 'Celular',
  website: 'Página web',
  document_type: 'Tipo de documento',
  tax_id: 'NIT o documento',
  verification_digit: 'Dígito de verificación',
  person_type: 'Tipo de persona',
  tax_regime: 'Régimen',
  is_self_withholder: 'Autorretenedor',
  'address.address_line1': leido('Dirección', 'addresses.address_line1'),
  'address.address_line2': leido('Complemento', 'addresses.address_line2'),
  'address.city': leido('Ciudad', 'addresses.city'),
  'address.state_province': leido('Departamento', 'addresses.state_province'),
  'address.postal_code': leido('Código postal', 'addresses.postal_code'),
  'address.country_code': leido('País', 'addresses.country_code'),
  'address.municipality_code': leido('Código del municipio', 'addresses.municipality_code'),
  payment_terms: 'Condiciones de pago',
  currency: 'Moneda',
  lead_time_days: 'Días de entrega',
  supplier_category: 'Categoría',
  notes: 'Notas',
  state: 'Estado',
};

/** Sin otra principal, el punto de venta seguiría tomando el inventario de esta. */
const esLaPrincipal = (actual: unknown): string | undefined =>
  leerRuta(actual, 'is_default') === true
    ? 'Es la bodega predeterminada de la tienda. Deja antes otra como predeterminada, con `predeterminar`, y después desactiva esta.'
    : undefined;

export const inventario: Seccion = {
  id: 'inventario',
  label: 'Inventario y compras',
  ajustes: {
    existencias: ajustes('inventory', 'Existencias', {
      low_stock_threshold: 'Alerta de stock bajo (cantidad)',
      low_stock_alerts_scope: 'Bodegas de la alerta',
      pos_stock_scope: 'De dónde vende el POS',
      out_of_stock_action: 'Qué pasa al agotarse',
      track_inventory: 'Llevar inventario',
      allow_negative_stock: 'Sobreventa',
      allow_ingredient_overuse: 'Sobreuso de insumos',
      purchase_layout_mode: 'Diseño del punto de compra',
    }),
    costeo: ajustes(
      'inventory',
      'Costeo del inventario',
      { costing_method: 'Cómo se valora el inventario' },
      {
        aviso:
          'Cambia el costo y la utilidad de lo que se venda desde ahora, y con ellos tu contabilidad. No recalcula lo anterior. Consulta a tu contador.',
      },
    ),
    vencimiento_compras: {
      label: 'Cuándo vence una compra a cuotas',
      lee: 'GET store/purchase-due-rule',
      cambios: {
        editar: op(
          'PUT store/purchase-due-rule',
          'Cambiar cuándo vence una compra a cuotas',
          {
            rule: 'Vence con',
            days: 'Días',
            apply_to_open: {
              label: 'Aplicar también a las compras abiertas, al aprobar',
              sin_antes: true,
            },
          },
          {
            revisa: {
              rutas: [],
              con: async (_mirar, { apply_to_open }, actual) =>
                apply_to_open === true
                  ? `Se hace una sola vez, al aprobar: cambia cuándo vencen las compras abiertas que siguen esta regla. Hoy hay ${Number(leerRuta(actual, 'open_purchases') ?? 0)} a cuotas.`
                  : 'Las compras abiertas siguen venciendo como están.',
            },
          },
        ),
      },
    },
    bodegas: {
      label: 'Bodegas',
      lee: 'GET store/inventory/locations',
      uno: 'GET store/inventory/locations/:id',
      ve: { is_default: 'Predeterminada' },
      cambios: {
        crear: op('POST store/inventory/locations', 'Crear una bodega', BODEGA),
        editar: op('PATCH store/inventory/locations/:id', 'Cambiar la bodega', BODEGA, {
          grupos: ['address'],
          no_si: ({ is_active }, actual) =>
            is_active === false ? esLaPrincipal(actual) : undefined,
        }),
        predeterminar: op(
          'PATCH store/inventory/locations/:id/set-default',
          'Dejar como predeterminada la bodega',
        ),
        desactivar: op(
          'DELETE store/inventory/locations/:id',
          'Desactivar la bodega',
          undefined,
          {
            no_si: (_datos, actual) => esLaPrincipal(actual),
            aviso: 'Queda inactiva, no se borra. Se activa otra vez al editarla.',
          },
        ),
      },
    },
    proveedores: {
      label: 'Proveedores',
      lee: 'GET store/inventory/suppliers',
      uno: 'GET store/inventory/suppliers/:id',
      personal: true,
      cambios: {
        crear: op('POST store/inventory/suppliers', 'Crear un proveedor', PROVEEDOR),
        editar: op('PATCH store/inventory/suppliers/:id', 'Cambiar el proveedor', PROVEEDOR, {
          grupos: ['address'],
        }),
        cambiar_estado: op(
          'PATCH store/inventory/suppliers/:id/state',
          'Activar o desactivar el proveedor',
          { state: 'Estado' },
        ),
        eliminar: op('DELETE store/inventory/suppliers/:id', 'Eliminar el proveedor', undefined, {
          aviso:
            'Queda archivado, y deja de ser la transportadora de los métodos de envío y las rutas que lo usan.',
        }),
      },
    },
  },
  en_el_panel: {
    'Reiniciar los costos':
      'Vendix no tiene esa opción en Configuración: el costo de un producto sale de sus compras y ajustes de inventario.',
    'Aprobación y recepción de compras':
      'No son ajustes de la tienda: cada orden se aprueba y se recibe en Órdenes › Órdenes de Compra. Quién puede aprobar se decide con los permisos de su rol, en Equipo.',
    'Cuenta bancaria del proveedor':
      'A esa cuenta se le paga: la escribe la persona en Inventario › Proveedores.',
  },
};
