import { ajustes, lista, op, type Campos, type Seccion } from '../mcp-config.types';

const CAJA: Campos = {
  name: 'Nombre',
  code: 'Código',
  description: 'Descripción',
  default_opening_amount: 'Base de apertura',
  location_id: lista('Bodega de la que vende', 'bodegas'),
  is_active: 'Activa',
};

export const caja: Seccion = {
  id: 'caja',
  label: 'Caja',
  ajustes: {
    reglas_caja: ajustes('pos', 'Reglas de caja', {
      'cash_register.enabled': 'Usar cajas',
      'cash_register.require_session_for_sales': 'Caja abierta para vender',
      'cash_register.require_closing_count': 'Conteo al cerrar',
      'cash_register.blind_close': 'Cierre ciego',
      'cash_register.track_non_cash_payments': 'Pagos sin efectivo en el cierre',
      'cash_register.allow_multiple_sessions_per_user': 'Varias cajas por cajero',
      'cash_register.include_products_in_close': 'Productos en el cierre',
      'cash_register.reversals_detail_in_close': 'Canceladas y devueltas en el cierre',
      'cash_register.auto_create_default_register': 'Crear sola la primera caja',
    }),
    cajas: {
      label: 'Cajas',
      lee: 'GET store/cash-registers',
      consulta: { include_inactive: 'true' },
      uno: 'GET store/cash-registers/:id',
      cambios: {
        crear: op('POST store/cash-registers', 'Crear una caja', CAJA),
        editar: op('PUT store/cash-registers/:id', 'Cambiar la caja', CAJA),
        desactivar: op('DELETE store/cash-registers/:id', 'Desactivar la caja'),
      },
      nota: 'Una caja no se elimina: se desactiva y conserva su código. Para activarla otra vez, edita `is_active`.',
    },
    enviar_cierre: {
      label: 'Enviar cada cierre: quién lo recibe',
      lee: 'GET store/notification-recipients',
      en: 'recipients',
      consulta: { flow_key: 'cash_close_report' },
      nombre: ['name'],
      personal: true,
      cambios: {
        agregar: op(
          'POST store/notification-recipients',
          'Enviar cada cierre de caja a',
          {
            user_id: lista('Persona del equipo', 'usuarios'),
            channel: 'Por dónde',
            address: 'Correo o celular',
            name: 'Nombre',
          },
          { fijo: { flow_key: 'cash_close_report' } },
        ),
        quitar: op(
          'DELETE store/notification-recipients/:id',
          'Dejar de enviar los cierres de caja a',
        ),
      },
      nota: 'Va una persona del equipo (`user_id`) o una dirección de fuera (`address` y `name`). Quien no es del equipo debe confirmar que lo quiere recibir.',
    },
  },
  en_el_panel: {
    'Abrir y cerrar caja': 'Es una operación de la caja, no un ajuste: la hace el cajero en el Punto de venta.',
  },
};
