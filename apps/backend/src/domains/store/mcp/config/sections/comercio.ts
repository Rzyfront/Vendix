import {
  ajustes,
  filas,
  leido,
  lista,
  op,
  renglones,
  type Ajuste,
  type Campos,
  type Seccion,
} from '../mcp-config.types';
import { enOrden, leerRuta } from '../mcp-config.text';

/** Esta ruta guarda la tienda en línea encendida, aunque solo cambie un texto. */
const enciende = (actual: unknown): string =>
  leerRuta(actual, 'enabled') === true
    ? ''
    : 'La tienda en línea está apagada: al aprobar queda encendida y, si no tiene dirección web, se le crea una.';

/** Las reglas de la tienda en línea: una ruta, varias tarjetas del panel. */
const reglas = (label: string, datos: Campos): Ajuste => ({
  label,
  lee: 'GET store/ecommerce/settings',
  en: 'config',
  cambios: {
    editar: op('PATCH store/ecommerce/rules', `Cambiar ${label.toLowerCase()} en línea`, datos),
  },
});

const METODO: Campos = {
  name: 'Nombre',
  min_order_amount: 'Pedido mínimo',
  max_order_amount: 'Pedido máximo',
  collects_payment: 'Cobra al entregar',
  payment_timing: 'Cuándo se paga',
  generates_transport_cost: 'Cómo se le paga a quien entrega',
  cost_settlement_timing: 'Cuándo se liquida a quien entrega',
  default_vehicle_id: lista('Vehículo', 'vehiculos'),
  default_driver_user_id: lista('Repartidor', 'usuarios'),
  default_carrier_supplier_id: lista('Transportadora', 'proveedores'),
  distance_pricing_enabled: 'Cobrar por distancia',
  origin_latitude: 'Latitud de salida',
  origin_longitude: 'Longitud de salida',
};

const ZONA: Campos = {
  name: 'Nombre',
  display_name: 'Nombre que ve el cliente',
  countries: 'Países',
  regions: 'Departamentos',
  cities: 'Ciudades',
  zip_codes: 'Códigos postales',
  is_active: 'Activa',
};

const TARIFA: Campos = {
  name: 'Nombre',
  shipping_method_id: lista('Método de envío', 'metodos_envio'),
  type: 'Cómo se cobra',
  base_cost: 'Valor base',
  per_unit_cost: 'Valor por unidad',
  min_val: 'Desde',
  max_val: 'Hasta',
  free_shipping_threshold: 'Envío gratis desde',
  distance_tiers: {
    label: 'Precio por distancia',
    leer: filas('distance_tiers', 'from_km', 'to_km', 'price'),
  },
  tax_category_id: lista('Impuesto', 'impuestos'),
  tax_is_inclusive: 'Impuesto incluido',
  is_active: 'Activa',
};

export const comercio: Seccion = {
  id: 'comercio',
  label: 'Comercio en línea',
  ajustes: {
    publicacion: ajustes('publication', 'Publicación', {
      store_published: 'Tienda publicada',
      ecommerce_enabled: 'Tienda en línea',
      landing_enabled: 'Página de presentación',
      maintenance_mode: 'En mantenimiento',
      maintenance_message: 'Mensaje de mantenimiento',
      allow_public_access: 'Entrada sin cuenta',
    }),
    recibir_pedidos: {
      label: 'Recibir pedidos en línea',
      lee: 'GET store/ecommerce/settings',
      en: 'config.general',
      cambios: {
        editar: op(
          'PATCH store/ecommerce/availability',
          'Cambiar si la tienda en línea recibe pedidos',
          {
            store_available: 'Recibe pedidos',
            unavailable_message: 'Mensaje cuando no recibe',
          },
          { exige: ['store_available'] },
        ),
      },
    },
    region: reglas('Moneda e idioma', {
      'general.currency': 'Moneda en línea',
      'general.locale': 'Idioma en línea',
      'general.timezone': 'Zona horaria en línea',
    }),
    carrito: reglas('Carrito', {
      'cart.allow_guest_checkout': 'Comprar sin cuenta',
      'cart.max_quantity_per_item': 'Máximo por producto (0 es sin límite)',
      'cart.cart_expiration_hours': 'Horas que dura el carrito (0 es nunca)',
      'cart.save_for_later': 'Guardar para después',
    }),
    pago: reglas('Pago', {
      'checkout.require_registration': 'Compra con registro',
      'checkout.allow_guest_booking': 'Reservar sin cuenta',
      'checkout.guest_email_required': 'Pedir el correo a quien no tiene cuenta',
      'checkout.create_account_after_order': 'Ofrecer crear la cuenta al terminar',
      'checkout.terms_required': 'Aceptar los términos',
      'checkout.guest_newsletter_opt_in': 'Ofrecer novedades por correo',
      'checkout.whatsapp_checkout': 'Enviar al cliente a WhatsApp al terminar',
      'checkout.whatsapp_number': 'Número de WhatsApp',
      'checkout.whatsapp_pitch': 'Mensaje de WhatsApp',
      'checkout.require_payment_receipt': 'Comprobante obligatorio',
      'checkout.show_tax_breakdown': 'Mostrar los impuestos',
      'checkout.cross_sell.enabled': 'Sugerencias antes de pagar',
      'checkout.cross_sell.title': 'Título de las sugerencias',
      'checkout.cross_sell.product_ids': lista('Productos sugeridos', 'productos'),
      'checkout.cross_sell.category_ids': lista('Categorías sugeridas', 'categorias'),
      'checkout.cross_sell.max_items': 'Máximo de sugerencias',
    }),
    catalogo: reglas('Catálogo', {
      'catalog.show_out_of_stock': 'Mostrar productos agotados',
      'catalog.show_variants': 'Variantes',
      'catalog.allow_reviews': 'Reseñas',
      'catalog.show_related_products': 'Productos relacionados',
      'catalog.enable_sale_unit_selector': 'Presentación de venta',
      'catalog.show_preparation_time': 'Tiempo de preparación',
      'catalog.products_per_page': 'Productos por página',
      'catalog.enable_filters': 'Filtros',
      'catalog.enable_quick_filters': 'Filtros rápidos',
    }),
    seguimiento: reglas('Seguimiento del pedido', {
      'orders.hide_prep_eta': 'Ocultar el tiempo estimado',
      'orders.hide_tracking_progress': 'Ocultar la barra de avance',
    }),
    adiciones: ajustes('product_options', 'Adiciones en línea', {
      allow_online: 'El cliente escoge adiciones en línea',
    }),
    portada: {
      label: 'Portada de la tienda en línea',
      lee: 'GET store/ecommerce/settings',
      en: 'config',
      cambios: {
        editar: op('PATCH store/ecommerce/settings', 'Cambiar la portada de la tienda en línea', {
          'ecommerce.inicio.titulo': leido('Título', 'inicio.titulo'),
          'ecommerce.inicio.parrafo': leido('Texto', 'inicio.parrafo'),
        }, { aviso: enciende }),
      },
    },
    pie_de_pagina: {
      label: 'Pie de página de la tienda en línea',
      lee: 'GET store/ecommerce/settings',
      en: 'config',
      cambios: {
        editar: op(
          'PATCH store/ecommerce/settings',
          'Cambiar el pie de página de la tienda en línea',
          {
            'ecommerce.footer.store_info.tagline': leido('Frase', 'footer.store_info.tagline'),
            'ecommerce.footer.store_info.about_us': leido('Quiénes somos', 'footer.store_info.about_us'),
            'ecommerce.footer.store_info.support_email': leido(
              'Correo de ayuda',
              'footer.store_info.support_email',
            ),
            'ecommerce.footer.links': leido('Enlaces', 'footer.links'),
            'ecommerce.footer.help.faq': leido('Preguntas frecuentes', 'footer.help.faq'),
            'ecommerce.footer.help.shipping_info': leido('Envíos', 'footer.help.shipping_info'),
            'ecommerce.footer.help.returns_info': leido('Devoluciones', 'footer.help.returns_info'),
            'ecommerce.footer.social.facebook': leido('Facebook', 'footer.social.facebook'),
            'ecommerce.footer.social.instagram': leido('Instagram', 'footer.social.instagram'),
            'ecommerce.footer.social.tiktok': leido('TikTok', 'footer.social.tiktok'),
            'ecommerce.footer.show_powered_by': leido('Mostrar «Hecho con Vendix»', 'footer.show_powered_by'),
          },
          // El pie se guarda entero: lo que no se envíe se perdería.
          { completo: true, aviso: enciende },
        ),
      },
    },
    metodos_envio: {
      label: 'Métodos de envío',
      lee: 'GET store/shipping-methods',
      uno: 'GET store/shipping-methods/:methodId',
      ve: { type: 'Tipo', is_active: 'Activo', display_order: 'Orden' },
      cambios: {
        editar: op('PATCH store/shipping-methods/:methodId', 'Cambiar el método de envío', METODO),
        activar: op(
          'PATCH store/shipping-methods/:methodId/enable',
          'Activar el método de envío',
          undefined,
          {
            aviso:
              'Sus tarifas no se encienden solas: las que estén apagadas se activan una por una en Tarifas de envío.',
          },
        ),
        desactivar: op(
          'PATCH store/shipping-methods/:methodId/disable',
          'Desactivar el método de envío',
          undefined,
          {
            aviso:
              'También se apagan todas sus tarifas, y al activarlo de nuevo no se encienden solas.',
          },
        ),
        ordenar: op('POST store/shipping-methods/reorder', 'Ordenar los métodos de envío', {
          methods: renglones('Orden', { id: 'metodos_envio' }),
        }, { aviso: enOrden() }),
        eliminar: op(
          'DELETE store/shipping-methods/:methodId',
          'Quitar el método de envío',
          undefined,
          { aviso: 'También se eliminan sus tarifas, y no se pueden recuperar.' },
        ),
      },
      nota: 'Para usar uno nuevo, mira `metodos_envio_disponibles`.',
    },
    metodos_envio_disponibles: {
      label: 'Métodos de envío que se pueden agregar',
      lee: 'GET store/shipping-methods/available',
      ve: { type: 'Tipo', description: 'Descripción' },
      cambios: {
        agregar: op(
          'POST store/shipping-methods/enable/:systemMethodId',
          'Agregar el método de envío',
          METODO,
          { aviso: 'También se copian las zonas y tarifas que Vendix trae para ese método.' },
        ),
      },
    },
    zonas_envio: {
      label: 'Zonas de envío',
      lee: 'GET store/shipping-zones',
      cambios: {
        crear: op('POST store/shipping-zones', 'Crear una zona de envío', ZONA),
        editar: op('PATCH store/shipping-zones/:id', 'Cambiar la zona de envío', ZONA),
        eliminar: op('DELETE store/shipping-zones/:id', 'Eliminar la zona de envío', undefined, {
          aviso: 'También se eliminan sus tarifas.',
        }),
      },
    },
    tarifas_envio: {
      label: 'Tarifas de envío',
      lee: 'GET store/shipping-zones/with-rates',
      dentro: 'shipping_rates',
      nombre: ['name|type', 'shipping_method.name'],
      ve: { shipping_zone_id: 'Zona' },
      cambios: {
        crear: op('POST store/shipping-zones/rates', 'Crear una tarifa de envío', {
          shipping_zone_id: lista('Zona', 'zonas'),
          ...TARIFA,
        }),
        editar: op('PATCH store/shipping-zones/rates/:id', 'Cambiar la tarifa de envío', TARIFA),
        eliminar: op('DELETE store/shipping-zones/rates/:id', 'Eliminar la tarifa de envío'),
      },
    },
  },
  en_el_panel: {
    'Logo, fotos y orden de la página':
      'Son imágenes y se acomodan viendo el resultado, en Comercio › Diseño.',
    'Productos destacados':
      'No es un ajuste de la tienda: se marca en cada producto, con «Producto destacado».',
  },
};
