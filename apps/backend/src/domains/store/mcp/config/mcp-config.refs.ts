import type { PanelRoute } from './mcp-panel.service';

interface Fuente {
  /** Cómo se le dice a la persona: «No existe esa bodega». */
  label: string;
  lee: PanelRoute;
  /** Con esta se pide uno solo; sin ella se recorre la lista. */
  uno?: PanelRoute;
  consulta?: Readonly<Record<string, unknown>>;
  /** Cada registro trae los que se buscan adentro. */
  dentro?: string;
  clave?: string;
  nombre?: readonly string[];
}

/**
 * De dónde sale el nombre de cada número interno. Son las mismas listas del
 * panel: solo traen lo de esta tienda y solo a quien puede verlas.
 */
export const LISTAS = {
  bodegas: { label: 'esa bodega', lee: 'GET store/inventory/locations' },
  roles: { label: 'ese rol', lee: 'GET store/roles' },
  permisos: {
    label: 'ese permiso',
    lee: 'GET store/roles/permissions/available',
    nombre: ['description|name'],
  },
  usuarios: {
    label: 'esa persona',
    lee: 'GET store/users/management',
    nombre: ['first_name', 'last_name'],
  },
  productos: {
    label: 'ese producto',
    lee: 'GET store/products',
    uno: 'GET store/products/:id',
  },
  impuestos: { label: 'ese impuesto', lee: 'GET store/taxes' },
  cajas: {
    label: 'esa caja',
    lee: 'GET store/cash-registers',
    consulta: { include_inactive: 'true' },
  },
  pantallas: { label: 'esa pantalla de cocina', lee: 'GET store/kds' },
  impresoras: {
    label: 'esa impresora',
    lee: 'GET store/vendix-print/agents',
    dentro: 'printers',
  },
  metodos_envio: {
    label: 'ese método de envío',
    lee: 'GET store/shipping-methods',
  },
  metodos_pago: {
    label: 'ese método de pago',
    lee: 'GET store/payment-methods',
    nombre: ['display_name|system_payment_method.display_name'],
  },
  categorias: { label: 'esa categoría', lee: 'GET store/categories' },
  zonas: { label: 'esa zona', lee: 'GET store/shipping-zones' },
  vehiculos: {
    label: 'ese vehículo',
    lee: 'GET store/vehicles',
    nombre: ['plate'],
  },
  proveedores: {
    label: 'ese proveedor',
    lee: 'GET store/inventory/suppliers',
  },
  profesionales: {
    label: 'esa persona del equipo de servicio',
    lee: 'GET store/reservations/providers',
    nombre: ['display_name'],
  },
  fichas: {
    label: 'esa plantilla de ingreso',
    lee: 'GET store/data-collection/templates',
  },
  estaciones: { label: 'esa estación', lee: 'GET store/service-stations' },
  cuentas: {
    label: 'esa cuenta contable',
    lee: 'GET store/accounting/chart-of-accounts',
    uno: 'GET store/accounting/chart-of-accounts/:id',
    nombre: ['code', 'name'],
  },
  cuentas_banco: {
    label: 'esa cuenta bancaria',
    lee: 'GET store/payments/bank-accounts',
    nombre: ['bank_name', 'name'],
  },
  tipos_habitacion: {
    label: 'ese tipo de habitación',
    lee: 'GET store/hospitality/unit-types',
  },
  habitaciones: {
    label: 'esa habitación',
    lee: 'GET store/hospitality/units',
    nombre: ['code'],
  },
  temporadas: { label: 'esa temporada', lee: 'GET store/hospitality/seasons' },
  politicas: {
    label: 'esa política de cancelación',
    lee: 'GET store/hospitality/cancellation-policies',
  },
  plantillas_correo: {
    label: 'esa plantilla de correo',
    lee: 'GET store/email-template-library',
  },
  plantillas_whatsapp: {
    label: 'esa plantilla de WhatsApp',
    lee: 'GET store/customers/crm/whatsapp-templates',
  },
} as const satisfies Record<string, Fuente>;

export type Lista = keyof typeof LISTAS;
export const fuente = (lista: Lista): Fuente => LISTAS[lista];
