export interface AppModule {
  key: string;
  label: string;
  description?: string;
  /** Icon of an organization module; the store ones come from `PANEL_CATALOG`. */
  icon?: string;
  isParent?: boolean;
  /** Pantalla retirada: el editor no la ofrece, pero conserva su valor. */
  retired?: boolean;
  children?: AppModule[];
}

// Constant: Configuration of modules per app type
export const APP_MODULES: {
  [key: string]: AppModule[];
  ORG_ADMIN: AppModule[];
  STORE_ADMIN: AppModule[];
} = {
  ORG_ADMIN: [
    {
      key: 'dashboard',
      icon: 'home',
      label: 'Panel Principal',
      description: 'Vista general de la organizaci\u00f3n',
    },
    {
      key: 'stores',
      icon: 'store',
      label: 'Tiendas',
      description: 'Gestionar tiendas de la organizaci\u00f3n',
    },
    {
      key: 'users',
      icon: 'users',
      label: 'Usuarios',
      description: 'Gestionar usuarios y permisos',
    },
    {
      key: 'domains',
      icon: 'globe',
      label: 'Dominios',
      description: 'Gestionar dominios de la organizaci\u00f3n',
    },
    {
      key: 'audit',
      icon: 'eye',
      label: 'Auditor\u00eda',
      description: 'Logs de auditor\u00eda del sistema',
    },
    {
      key: 'settings',
      icon: 'settings',
      label: 'Configuraci\u00f3n',
      description: 'Ajustes de la organizaci\u00f3n',
      isParent: true,
      children: [
        {
          key: 'settings_operations',
          label: 'Operaci\u00f3n',
          description: 'Alcance operativo y modelo multi-tienda',
        },
        {
          key: 'settings_fiscal_scope',
          label: 'Modo fiscal',
          description:
            'Alcance fiscal y modelo DIAN por tienda u organizaci\u00f3n',
        },
        {
          key: 'settings_application',
          label: 'General',
          description: 'Configuraci\u00f3n general de la aplicaci\u00f3n',
        },
        {
          key: 'settings_payment_methods',
          label: 'M\u00e9todos de Pago',
          description: 'Configuraci\u00f3n de m\u00e9todos de pago',
        },
      ],
    },
    {
      key: 'accounting',
      icon: 'book-open',
      label: 'Contabilidad',
      description: 'Plan de cuentas y asientos contables',
    },
    {
      key: 'payroll',
      icon: 'banknote',
      label: 'N\u00f3mina',
      description: 'Gesti\u00f3n de n\u00f3mina consolidada',
    },
    {
      key: 'invoicing',
      icon: 'receipt',
      label: 'Facturaci\u00f3n',
      description: 'Facturas emitidas y documentos recibidos de proveedores',
    },
    {
      key: 'fiscal_operations',
      icon: 'clipboard-list',
      label: 'Operaci\u00f3n fiscal',
      description: 'Obligaciones, declaraciones, evidencias y cierres',
      isParent: true,
      children: [
        {
          key: 'fiscal_dashboard',
          label: 'Dashboard fiscal',
          description: 'Resumen de riesgos y vencimientos fiscales',
        },
        {
          key: 'fiscal_obligations',
          label: 'Obligaciones fiscales',
          description: 'Calendario y estados de obligaciones',
        },
        {
          key: 'fiscal_declarations',
          label: 'Declaraciones fiscales',
          description: 'Borradores trazables de declaraciones',
        },
        {
          key: 'fiscal_close',
          label: 'Cierre fiscal',
          description: 'Checklist y control de cierre mensual',
        },
        {
          key: 'fiscal_audit',
          label: 'Auditoría fiscal',
          description:
            'Evidencias, soportes y eventos auditables de la operación fiscal',
        },
        {
          key: 'fiscal_rules',
          label: 'Reglas fiscales',
          description: 'Reglas efectivas por a\u00f1o y entidad fiscal',
        },
      ],
    },
  ],
  STORE_ADMIN: [
    // M\u00f3dulos principales (standalone - sin hijos)
    {
      key: 'dashboard',
      label: 'Panel Principal',
      description: 'Vista general de la tienda',
    },
    {
      key: 'pos',
      label: 'Punto de Venta',
      description: 'Ventas en tienda f\u00edsica',
    },
    {
      key: 'products',
      label: 'Productos',
      description: 'Gestionar cat\u00e1logo de productos',
      isParent: true,
      children: [
        {
          key: 'products_list',
          label: 'Lista',
          description: 'Listado y gesti\u00f3n de productos',
        },
        {
          key: 'products_categories',
          label: 'Categor\u00edas',
          description: 'Gestionar categor\u00edas de productos',
        },
        {
          key: 'products_brands',
          label: 'Marcas',
          description: 'Gestionar marcas de productos',
        },
        {
          key: 'products_option_groups',
          label: 'Adiciones',
          description: 'Grupos de adiciones de productos',
        },
        {
          key: 'settings_price_tiers',
          label: 'Precios y Tarifas',
          description:
            'Tarifas por tienda (mayorista, detal, por caja) para productos multi-tarifa',
        },
      ],
    },
    {
      key: 'ecommerce',
      label: 'E-commerce',
      description: 'Ventas online de la tienda',
    },
    // Catálogo de apps web (apps-module T6). Solo aparece en el menú cuando
    // `store_settings.apps.enabled === true`; esta key lo oculta por usuario.
    {
      key: 'apps',
      label: 'Apps',
      description: 'Catálogo de aplicaciones web de la tienda',
    },

    // \u00d3rdenes (padre con hijos)
    {
      key: 'orders',
      label: '\u00d3rdenes',
      description: 'Secci\u00f3n de \u00f3rdenes',
      isParent: true,
      children: [
        {
          key: 'orders_sales',
          label: '\u00d3rdenes de Venta',
          description: '\u00d3rdenes de venta',
        },
        {
          key: 'payments',
          label: 'Pagos',
          description: 'Pagos de clientes, validación de transferencias y avisos del banco',
        },
        {
          key: 'orders_purchase_orders',
          label: '\u00d3rdenes de Compra',
          description: '\u00d3rdenes de compra a proveedores',
        },
        {
          key: 'orders_quotations',
          label: 'Cotizaciones',
          description: 'Cotizaciones y presupuestos para clientes',
        },
        // Contratos de obra (A.2, ADR-02, FB-02). La pagina y la entrada del
        // sidebar llegan con C.2; la key se registra desde ahora para que el
        // gating por industria (`INDUSTRY_HIDDEN_MODULES`), el fallback de
        // panel_ui y el catalogo existan antes que el primer endpoint.
        {
          key: 'orders_contracts',
          label: 'Contratos',
          description: 'Contratos de obra y facturación AIU',
        },
        {
          key: 'orders_layaway',
          label: 'Plan Separe',
          description: 'Planes de pago a cuotas con reserva de productos',
        },
        {
          key: 'orders_reservations',
          label: 'Reservas',
          description: 'Gesti\u00f3n de reservas y agendamiento de servicios',
        },
        {
          key: 'orders_scheduled',
          label: 'Pedidos programados',
          description: 'Agenda de pedidos con fecha de entrega y lista de producci\u00f3n',
        },
        {
          key: 'orders_service_stations',
          label: 'Estaciones de Servicio',
          description: 'Gesti\u00f3n de bah\u00edas, puestos f\u00edsicos y horarios de servicio',
        },
      ],
    },

    // Despacho (padre con hijos)
    {
      key: 'dispatch',
      label: 'Despacho',
      description: 'Gesti\u00f3n de despacho, rutas, env\u00edos y flota',
      isParent: true,
      children: [
        {
          key: 'orders_dispatch_notes',
          label: 'Remisiones',
          description: 'Notas de despacho / remisiones',
        },
        {
          key: 'orders_dispatch_routes',
          label: 'Rutas',
          description: 'Rutas de despacho DSD con recaudo en ruta',
        },
        {
          key: 'settings_shipping',
          label: 'M\u00e9todos de Env\u00edo',
          description: 'Configuraci\u00f3n de m\u00e9todos y zonas de env\u00edo',
        },
        {
          key: 'dispatch_fleet',
          label: 'Flota',
          description: 'Veh\u00edculos y conductores de la flota',
        },
      ],
    },

    // Inventario (padre con hijos)
    {
      key: 'inventory',
      label: 'Inventario',
      description: 'Secci\u00f3n de inventario',
      isParent: true,
      children: [
        {
          key: 'inventory_pop',
          label: 'Punto de Compra',
          description: 'Punto de compra a proveedores',
        },
        {
          key: 'inventory_adjustments',
          label: 'Ajustes de Stock',
          description: 'Ajustes manuales de inventario',
        },
        {
          key: 'inventory_locations',
          label: 'Ubicaciones',
          description: 'Ubicaciones de almacenamiento',
        },
        {
          key: 'inventory_suppliers',
          label: 'Proveedores',
          description: 'Directorio de proveedores',
        },
        {
          key: 'inventory_movements',
          label: 'Movimientos',
          description: 'Historial de movimientos de inventario',
        },
        {
          key: 'inventory_transfers',
          label: 'Transferencias',
          description: 'Transferencias de inventario entre ubicaciones',
        },
        {
          key: 'inventory_serials',
          label: 'Números de Serie',
          description: 'Gestión y seguimiento de números de serie',
        },
      ],
    },

    // Clientes (padre con hijos)
    {
      key: 'customers',
      label: 'Clientes',
      description: 'Secci\u00f3n de clientes',
      isParent: true,
      children: [
        {
          key: 'customers_all',
          label: 'Todos los Clientes',
          description: 'Directorio completo de clientes',
        },
        // CRM real (apps-module T0): antes sin key y con `alwaysVisible`.
        {
          key: 'customers_inbox',
          label: 'Bandeja',
          description: 'Conversaciones con clientes de todos los canales',
        },
        {
          key: 'customers_pipeline',
          label: 'Pipeline',
          description: 'Oportunidades de venta por etapa',
        },
        {
          key: 'customers_tasks',
          label: 'Tareas',
          description: 'Seguimientos pendientes con clientes',
        },
        {
          key: 'customers_segments',
          label: 'Segmentos',
          description: 'Grupos de clientes y campañas. Si lo apagas, también se oculta la pestaña de WhatsApp en Configuración → Plantillas.',
        },
        {
          key: 'customers_reviews',
          label: 'Rese\u00f1as',
          description: 'Rese\u00f1as de clientes',
        },
        {
          key: 'customers_data_collection',
          label: 'Recolección de Datos',
          description: 'Campos personalizados y formularios de preconsulta',
        },
        {
          key: 'customers_crm',
          label: 'Landing de captación',
          description: 'Landing page generada con IA y captura de contactos',
        },
      ],
    },

    // Marketing (padre con hijos)
    {
      key: 'marketing',
      label: 'Marketing',
      description: 'Secci\u00f3n de marketing',
      isParent: true,
      children: [
        {
          key: 'marketing_promotions',
          label: 'Promociones',
          description: 'Promociones y descuentos',
        },
        {
          key: 'marketing_coupons',
          label: 'Cupones',
          description: 'Cupones de descuento',
        },
        {
          key: 'marketing_loyalty',
          label: 'Fidelidad',
          description: 'Tarjeta de sellos y premios',
        },
        {
          key: 'marketing_anuncios',
          label: 'Anuncios',
          description: 'Creatividades promocionales con IA',
        },
        {
          key: 'marketing_email_templates',
          label: 'Plantillas de correo',
          description: 'Pestaña de correo del módulo Plantillas (Configuración)',
        },
        {
          key: 'marketing_social_sales',
          label: 'Conectores',
          description: 'Conexiones externas de la tienda (antes «Canales»): WhatsApp, mensajes y correo',
        },
      ],
    },

    // Anal\u00edticas (padre con hijos)
    {
      key: 'analytics',
      label: 'Anal\u00edticas',
      description: 'Secci\u00f3n de anal\u00edticas',
      isParent: true,
      children: [
        {
          key: 'analytics_overview',
          label: 'Resumen',
          description: 'Resumen general de anal\u00edticas',
        },
        {
          key: 'analytics_sales',
          label: 'Ventas',
          description: 'M\u00e9tricas de ventas',
        },
        {
          key: 'analytics_purchases',
          label: 'Compras',
          description: 'Órdenes de compra y proveedores',
        },
        {
          key: 'analytics_reviews',
          label: 'Reseñas',
          description: 'Opiniones y valoraciones de clientes',
        },
        {
          key: 'analytics_inventory',
          label: 'Anal\u00edticas de Inventario',
          description: 'An\u00e1lisis de inventario y rotaci\u00f3n',
        },
        {
          key: 'analytics_products',
          label: 'Anal\u00edticas de Productos',
          description: 'Desempe\u00f1o de productos y cat\u00e1logo',
        },
        {
          key: 'analytics_customers',
          label: 'Anal\u00edticas de Clientes',
          description: 'Resumen y segmentaci\u00f3n de clientes',
        },
        {
          key: 'analytics_financial',
          label: 'Financiero',
          description: 'P\u00e9rdidas y ganancias, m\u00e1rgenes financieros',
        },
        {
          key: 'analytics_dispatch',
          label: 'Despachos',
          description: 'Cumplimiento de entrega, portadores y recaudo de rutas',
        },
      ],
    },

    // Gastos
    {
      key: 'expenses',
      label: 'Gastos',
      description: 'Secci\u00f3n de gastos',
    },

    // Restaurant Operations (Restaurant Suite — Fase I). Parent module
    // hidden by `INDUSTRY_HIDDEN_MODULES` for retail/manufacturing/service;
    // visible only when the store's industry includes `restaurant`.
    {
      key: 'restaurant_ops',
      label: 'Operaciones de Restaurante',
      description:
        'Recetas, producci\u00f3n, comandas (KDS), mesas y cartas',
      isParent: true,
      children: [
        {
          key: 'restaurant_ops_recipes',
          label: 'Recetas',
          description: 'Recetas (BOM) y sub-recetas de la tienda',
        },
        {
          key: 'restaurant_ops_production',
          label: 'Producci\u00f3n',
          description: '\u00d3rdenes de producci\u00f3n y stock en lote',
        },
        {
          key: 'restaurant_ops_kds',
          label: 'Comandas',
          description: 'Pantalla de cocina (KDS) y tickets en vivo',
        },
        {
          key: 'restaurant_ops_tables',
          label: 'Mesas',
          description: 'Mapa de mesas, sesiones y consumo en mesa',
        },
        {
          key: 'restaurant_ops_menus',
          label: 'Cartas',
          description: 'Cartas p\u00fablicas, secciones y ventanas',
        },
      ],
    },

    // Manufactura (MVP). Parent module hidden by `INDUSTRY_HIDDEN_MODULES`
    // for every industry except `manufacturing`.
    {
      key: 'manufacturing',
      label: 'Manufactura',
      description: 'F\u00f3rmulas, \u00f3rdenes de producci\u00f3n y configuraci\u00f3n de planta',
      isParent: true,
      children: [
        {
          key: 'manufacturing_formulas',
          label: 'F\u00f3rmulas',
          description: 'F\u00f3rmulas de fabricaci\u00f3n con merma y costo te\u00f3rico',
        },
        {
          key: 'manufacturing_orders',
          label: '\u00d3rdenes de producci\u00f3n',
          description: 'Planeaci\u00f3n, lanzamiento y cierre de la producci\u00f3n',
        },
        {
          key: 'manufacturing_settings',
          label: 'Planta',
          description: 'Bodegas, m\u00e9todo de costeo y lotes de producci\u00f3n',
        },
      ],
    },

    // Memberships (Membership Suite). Parent module hidden by
    // `INDUSTRY_HIDDEN_MODULES` for retail/restaurant/manufacturing/service;
    // visible only when the store's industry includes `gym`.
    {
      key: 'memberships',
      label: 'Zona Fit',
      description: 'Planes, socios y control de accesos de membres\u00edas',
      isParent: true,
      children: [
        {
          key: 'memberships_plans',
          label: 'Planes',
          description: 'Planes y tarifas de membres\u00eda',
        },
        {
          key: 'memberships_members',
          label: 'Miembros',
          description: 'Directorio y estado de miembros',
        },
        {
          key: 'memberships_access',
          label: 'Accesos',
          description: 'Control de accesos y check-in de socios',
        },
      ],
    },

    // Hotelería (Hospitality Suite, H0.1). Parent module hidden by
    // `INDUSTRY_HIDDEN_MODULES` for every industry except `hospitality`.
    {
      key: 'hospitality',
      label: 'Hotelería',
      description: 'Habitaciones, reservas y recepci\u00f3n del hotel',
      isParent: true,
      children: [
        {
          key: 'hospitality_rooms',
          label: 'Habitaciones',
          description: 'Tipos de habitaci\u00f3n y habitaciones del hotel',
        },
        {
          key: 'hospitality_reservations',
          label: 'Reservas',
          description: 'Reservas por noches de las habitaciones del hotel',
        },
        {
          key: 'hospitality_rates',
          label: 'Tarifas',
          description: 'Planes tarifarios y precio por noche por día de la semana',
        },
      ],
    },

    // Administración (flujos-documental S1). Gated by industry
    // `administration` (MODULE_INDUSTRIES), always enforced.
    {
      key: 'flows',
      label: 'Flujos',
      description: 'Procesos con etapas, responsables, aprobaciones y plazos',
      isParent: true,
      children: [
        {
          key: 'flows_list',
          label: 'Todos los flujos',
          description: 'Diseño de flujos y solicitudes en curso',
        },
        {
          key: 'flows_inbox',
          label: 'Mis tareas',
          description: 'Tareas asignadas al usuario o a sus grupos',
        },
        {
          key: 'flows_board',
          label: 'Tablero general',
          description: 'Solicitudes de todos los flujos por etapa',
        },
        {
          key: 'flows_insights',
          label: 'Analítica IA',
          description: 'Consumo de tokens de IA de los flujos y resumen semanal',
        },
        {
          key: 'flows_templates',
          label: 'Galería de plantillas',
          description: 'Flujos listos para activar',
        },
        {
          key: 'flows_records',
          label: 'Registros',
          description: 'Colecciones y registros propios de la empresa',
        },
        {
          key: 'flows_connectors',
          label: 'Conectores',
          description: 'Conectores de mensajería de los flujos',
        },
        {
          key: 'flows_integrations',
          label: 'Integraciones',
          description: 'Llaves de API, webhooks y secretos',
        },
        {
          key: 'flows_usage',
          label: 'Uso del plan',
          description: 'Consumo del mes frente a los límites del plan',
        },
        {
          key: 'flows_audit',
          label: 'Auditoría',
          description: 'Registro inmutable de definiciones, decisiones, documentos y secretos',
        },
        {
          key: 'flows_exports',
          label: 'Exportación',
          description: 'Descarga completa de flujos, solicitudes y expedientes en ZIP',
        },
        {
          key: 'flows_help',
          label: 'Ayuda',
          description: 'Preguntas frecuentes y guías del módulo',
        },
      ],
    },
    {
      key: 'documents',
      label: 'Documentos',
      description: 'Expedientes, archivos y documentos de cada solicitud',
      isParent: true,
      children: [
        {
          key: 'documents_dossiers',
          label: 'Expedientes',
          description: 'Expedientes de cada solicitud',
        },
        {
          key: 'documents_search',
          label: 'Búsqueda',
          description: 'Búsqueda de documentos por contenido y metadatos',
        },
        {
          key: 'documents_folders',
          label: 'Carpetas',
          description: 'Documentos agrupados por cliente, proveedor o empleado',
        },
        {
          key: 'documents_expiring',
          label: 'Por vencer',
          description: 'Documentos próximos a vencer',
        },
        {
          key: 'documents_retention',
          label: 'Retención',
          description: 'Políticas de retención y purgas',
        },
        {
          key: 'documents_templates',
          label: 'Plantillas de documentos',
          description: 'Plantillas para generar documentos',
        },
      ],
    },

    // Facturaci\u00f3n (padre con hijos)
    {
      key: 'invoicing',
      label: 'Facturaci\u00f3n',
      description: 'Emisi\u00f3n y gesti\u00f3n de facturas electr\u00f3nicas',
      isParent: true,
      children: [
        {
          key: 'invoicing_invoices',
          label: 'Facturas',
          description: 'Listado y gesti\u00f3n de facturas electr\u00f3nicas',
        },
        {
          key: 'invoicing_resolutions',
          label: 'Resoluciones',
          description: 'Resoluciones de facturaci\u00f3n DIAN',
        },
        {
          key: 'invoicing_dian_config',
          label: 'Configuraci\u00f3n DIAN',
          description:
            'Par\u00e1metros y credenciales para facturaci\u00f3n electr\u00f3nica DIAN',
        },
      ],
    },

    // Reportes
    {
      key: 'reports',
      label: 'Reportes',
      description: 'Reportes y análisis de datos del negocio',
    },

    // Reportes → Despachos (módulo hermano plano; `reports` no tiene hijos)
    {
      key: 'reports_dispatch',
      label: 'Despachos',
      description: 'Reportes de remisiones, rutas y flota',
    },

    // Contabilidad (padre con hijos)
    {
      key: 'accounting',
      label: 'Contabilidad',
      description: 'Plan de cuentas y asientos contables',
      isParent: true,
      children: [
        {
          key: 'accounting_journal_entries',
          label: 'Asientos Contables',
          description: 'Registro de asientos contables',
        },
        {
          key: 'accounting_chart_of_accounts',
          label: 'Plan de Cuentas',
          description: 'Estructura de cuentas contables',
        },
        {
          key: 'accounting_fiscal_periods',
          label: 'Periodos Fiscales',
          description: 'Gesti\u00f3n de periodos fiscales',
        },
        {
          key: 'accounting_account_mappings',
          label: 'Mapeo de Cuentas',
          description: 'Configuraci\u00f3n de cuentas contables por flujo',
        },
        {
          key: 'accounting_flows_dashboard',
          label: 'Flujos Contables',
          description: 'Dashboard de flujos contables autom\u00e1ticos',
        },
        {
          key: 'cartera_dashboard',
          label: 'Cartera',
          description: 'Dashboard de cartera con CxC y CxP',
        },
        {
          key: 'cartera_receivables',
          label: 'Cuentas por Cobrar',
          description: 'Gesti\u00f3n de cuentas por cobrar',
        },
        {
          key: 'cartera_payables',
          label: 'Cuentas por Pagar',
          description: 'Gesti\u00f3n de cuentas por pagar',
        },
        {
          key: 'cartera_aging',
          label: 'Cartera por Vencimiento',
          description: 'Reporte de antig\u00fcedad de cartera',
        },
        {
          key: 'accounting_withholding_tax',
          label: 'Retenciones',
          description:
            'Gesti\u00f3n de retenciones en la fuente y autoretenciones',
        },
        {
          key: 'accounting_exogenous',
          label: 'Info Ex\u00f3gena',
          description: 'Reportes de informaci\u00f3n ex\u00f3gena DIAN',
        },
        {
          key: 'taxes_ica',
          label: 'ICA Municipal',
          description: 'Impuesto de industria y comercio municipal',
        },
        {
          key: 'taxes',
          label: 'Impuestos de venta',
          description:
            'Impuestos que se cobran en la venta (IVA e INC, incluidos o adicionales)',
        },
      ],
    },

    // N\u00f3mina (padre con hijos)
    {
      key: 'payroll',
      label: 'N\u00f3mina',
      description:
        'Gesti\u00f3n de empleados y liquidaci\u00f3n de n\u00f3mina',
      isParent: true,
      children: [
        {
          key: 'payroll_employees',
          label: 'Empleados',
          description: 'Directorio de empleados',
        },
        {
          key: 'payroll_runs',
          label: 'Per\u00edodos de N\u00f3mina',
          description: 'Per\u00edodos y corridas de n\u00f3mina',
        },
        {
          key: 'payroll_settlements',
          label: 'Liquidaciones',
          description: 'Liquidaci\u00f3n por terminaci\u00f3n de empleados',
        },
        {
          key: 'payroll_novelties',
          label: 'Novedades',
          description:
            'Novedades de n\u00f3mina: incapacidades, licencias, horas extra y ausencias',
        },
        {
          key: 'payroll_advances',
          label: 'Adelantos',
          description: 'Adelantos y pr\u00e9stamos a empleados',
        },
        {
          key: 'payroll_pila',
          label: 'PILA',
          description:
            'Planilla Integrada de Liquidaci\u00f3n de Aportes (PILA)',
        },
        {
          key: 'payroll_settings',
          label: 'Configuraci\u00f3n N\u00f3mina',
          description: 'Reglas y par\u00e1metros de n\u00f3mina',
        },
      ],
    },
    {
      key: 'fiscal_operations',
      label: 'Operaci\u00f3n fiscal',
      description: 'Obligaciones, declaraciones, evidencias y cierres',
      isParent: true,
      children: [
        {
          key: 'fiscal_dashboard',
          label: 'Dashboard fiscal',
          description: 'Resumen de riesgos y vencimientos fiscales',
        },
        {
          key: 'fiscal_obligations',
          label: 'Obligaciones fiscales',
          description: 'Calendario y estados de obligaciones',
        },
        {
          key: 'fiscal_declarations',
          label: 'Declaraciones fiscales',
          description: 'Borradores trazables de declaraciones',
        },
        {
          key: 'fiscal_close',
          label: 'Cierre fiscal',
          description: 'Checklist y control de cierre mensual',
        },
        {
          key: 'fiscal_audit',
          label: 'Auditoría fiscal',
          description:
            'Evidencias, soportes y eventos auditables de la operación fiscal',
        },
        {
          key: 'fiscal_rules',
          label: 'Reglas fiscales',
          description: 'Reglas efectivas por a\u00f1o y entidad fiscal',
        },
      ],
    },

    // Configuraci\u00f3n (padre con hijos)
    {
      key: 'settings',
      label: 'Configuraci\u00f3n',
      description: 'Secci\u00f3n de configuraci\u00f3n',
      isParent: true,
      children: [
        {
          key: 'settings_general',
          label: 'General',
          description: 'Configuraci\u00f3n general de la tienda',
        },
        {
          key: 'settings_payments',
          label: 'M\u00e9todos de Pago',
          description: 'M\u00e9todos de pago aceptados',
        },
        {
          key: 'settings_templates',
          label: 'Plantillas',
          description: 'Plantillas de impresi\u00f3n, correo y WhatsApp',
        },
        {
          key: 'settings_print_formats',
          label: 'Formatos de Impresi\u00f3n',
          description: 'Pesta\u00f1a de impresi\u00f3n del m\u00f3dulo Plantillas',
        },
        {
          key: 'settings_imports',
          label: 'Importación inteligente',
          description: 'Importar datos desde Excel, CSV o texto con columnas',
        },
        {
          key: 'settings_appearance',
          retired: true,
          label: 'Apariencia',
          description: 'Personalizaci\u00f3n visual',
        },
        {
          key: 'settings_security',
          label: 'Seguridad',
          description: 'Configuraci\u00f3n de seguridad',
        },
        {
          key: 'settings_domains',
          label: 'Dominios',
          description: 'Dominios de la tienda online',
        },
        {
          key: 'settings_legal_documents',
          label: 'Documentos Legales',
          description:
            'Gestionar t\u00e9rminos, privacidad y documentos legales',
        },
        {
          key: 'settings_users',
          label: 'Usuarios',
          description: 'Gestionar usuarios de la tienda',
        },
        {
          key: 'settings_roles',
          label: 'Roles',
          description: 'Gestionar roles y permisos de la tienda',
        },
        {
          key: 'settings_cash_registers',
          // En el menú vive en Finanzas (QUI-1228); aquí sigue bajo
          // Configuración porque apagarla también la cierra.
          label: 'Cajas',
          description: 'Cajas, sesiones y cierres',
        },
      ],
    },
    // Ayuda (padre con hijos)
    {
      key: 'help',
      label: 'Ayuda',
      description: 'Secci\u00f3n de ayuda y soporte',
      isParent: true,
      children: [
        {
          key: 'help_support',
          label: 'Soporte',
          description: 'Acceso a la secci\u00f3n de soporte',
        },
        {
          key: 'help_pqrs',
          label: 'PQRS',
          description:
            'Conversaciones y solicitudes radicadas por tus clientes desde la tienda',
        },
        {
          key: 'help_center',
          label: 'Centro de Ayuda',
          description: 'Art\u00edculos y gu\u00edas del centro de ayuda',
        },
        {
          key: 'help_videos',
          label: 'Videos de Capacitación',
          description: 'Videos tutoriales oficiales y capacitaciones',
        },
      ],
    },
  ],
};
