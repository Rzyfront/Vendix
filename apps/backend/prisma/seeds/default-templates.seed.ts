import { PrismaClient } from '@prisma/client';
import { VENDIX_BRAND_COLORS } from '../../src/common/constants/vendix-brand-colors';
import { getPrismaClient } from './shared/client';

/**
 * Default Templates Seed
 * Crea plantillas de configuración por defecto para el sistema
 *
 * Solo incluye templates que realmente se usan en el código:
 * - store_default_settings: usado en settings.service.ts
 * - ecommerce_default_settings: usado en ecommerce.service.ts
 * - user_settings_default: usado en default-panel-ui.service.ts
 */
export async function seedDefaultTemplates(prisma?: PrismaClient) {
  const client = prisma || getPrismaClient();
  console.log('🌱 Seeding default templates...');

  const templates = [
    // ===== STORE SETTINGS TEMPLATE =====
    {
      template_name: 'store_default_settings',
      configuration_type: 'store_settings',
      template_data: {
        general: {
          timezone: 'America/Bogota',
          currency: 'COP',
          language: 'es',
          tax_included: false,
          industries: ['retail'],
        },
        inventory: {
          low_stock_threshold: 10,
          out_of_stock_action: 'hide',
          track_inventory: true,
          allow_negative_stock: false,
        },
        checkout: {
          require_customer_data: true,
          allow_guest_checkout: false,
          allow_partial_payments: false,
          require_payment_confirmation: true,
        },
        notifications: {
          low_stock_alerts: true,
          out_of_stock_alerts: true,
          new_online_order: true,
          new_customers_orders_alerts_email: true,
        },
        pos: {
          allow_anonymous_sales: true,
          anonymous_sales_as_default: true,
          business_hours: {
            monday: { open: '07:00', close: '20:00' },
            tuesday: { open: '07:00', close: '20:00' },
            wednesday: { open: '07:00', close: '20:00' },
            thursday: { open: '07:00', close: '20:00' },
            friday: { open: '07:00', close: '20:00' },
            saturday: { open: '10:00', close: '20:00' },
            sunday: { open: '10:00', close: '20:00' },
          },
          offline_mode_enabled: false,
          auto_print_receipt: false,
        },
        receipts: {
          print_receipt: true,
          email_receipt: true,
          receipt_header: '',
          receipt_footer: '¡Gracias por su compra!',
        },
        module_flows: {
          accounting: {
            enabled: false,
            invoicing: true,
            payments: true,
            expenses: true,
            payroll: true,
            credit_sales: true,
            inventory: true,
            returns: true,
            purchases: true,
            layaway: true,
            fixed_assets: true,
            withholding: true,
            settlements: true,
            wallet: true,
            cash_register: true,
            stock_transfers: true,
            commissions: true,
            ar_ap: true,
            installments: true,
          },
          payroll: {
            enabled: false,
          },
          invoicing: {
            enabled: false,
          },
        },
      },
      description: 'Configuración por defecto para tiendas',
      is_system: true,
    },

    // ===== E-COMMERCE TEMPLATE =====
    {
      template_name: 'ecommerce_default_settings',
      configuration_type: 'ecommerce',
      template_data: {
        inicio: {
          titulo: '',
          parrafo: '',
          logo_url: null,
          favicon_url: null,
          colores: {
            primary_color: VENDIX_BRAND_COLORS.primary,
            secondary_color: VENDIX_BRAND_COLORS.secondary,
            accent_color: VENDIX_BRAND_COLORS.accent,
          },
        },
        general: {
          currency: 'COP',
          locale: 'es-CO',
          timezone: 'America/Bogota',
        },
        slider: {
          enable: false,
          photos: [
            { url: null, title: '', caption: '', action_type: 'none' },
            { url: null, title: '', caption: '', action_type: 'none' },
            { url: null, title: '', caption: '', action_type: 'none' },
            { url: null, title: '', caption: '', action_type: 'none' },
            { url: null, title: '', caption: '', action_type: 'none' },
          ],
        },
        home_sections: {
          slider: {
            enabled: true,
            title: 'Slider principal',
            subtitle: 'La primera historia visual de tu tienda',
            sort_order: 10,
          },
          welcome: {
            enabled: false,
            title: '',
            subtitle: '',
            sort_order: 20,
          },
          categories: {
            enabled: true,
            title: 'Categorías',
            subtitle: 'Explora por tipo de producto',
            limit: 8,
            sort_order: 30,
          },
          brands: {
            enabled: true,
            title: 'Marcas',
            subtitle: 'Compra por tus marcas favoritas',
            limit: 8,
            sort_order: 40,
          },
          featured_products: {
            enabled: true,
            title: 'Productos destacados',
            subtitle: 'Selección especial de la tienda',
            limit: 16,
            sort_order: 50,
          },
          // Opt-in: disabled by default so existing storefronts keep their
          // current layout until the store explicitly turns it on.
          promotions: {
            enabled: false,
            title: 'Promociones activas',
            sort_order: 60,
          },
        },
        catalog: {
          products_per_page: 16,
          show_out_of_stock: false,
          allow_reviews: true,
          show_variants: true,
          show_related_products: false,
          enable_filters: false,
          // Opt-in: apagado por defecto para que las tiendas existentes
          // conserven la presentación por defecto hasta activarlo.
          enable_sale_unit_selector: false,
        },
        cart: {
          allow_guest_checkout: true,
          cart_expiration_hours: 24,
          max_quantity_per_item: 10,
          save_for_later: false,
        },
        checkout: {
          require_registration: false,
          guest_email_required: true,
          create_account_after_order: true,
          terms_required: false,
          guest_newsletter_opt_in: false,
          whatsapp_checkout: false,
          whatsapp_number: '',
        },
        shipping: {
          free_shipping_threshold: null,
          calculate_tax_before_shipping: true,
          multiple_shipping_addresses: false,
        },
        footer: {
          store_info: {
            about_us: '',
            support_email: '',
            tagline: 'Tu tienda de confianza para productos de calidad',
          },
          links: [
            { label: 'Productos', url: '/products', is_external: false },
            { label: 'Novedades', url: '/new', is_external: false },
            { label: 'Ofertas', url: '/sale', is_external: false },
          ],
          help: {
            faq: [
              {
                question: '¿Cómo puedo realizar un pedido?',
                answer:
                  'Navega por nuestro catálogo, agrega los productos que desees al carrito y sigue el proceso de checkout. Puedes pagar con diferentes métodos de pago disponibles.',
              },
              {
                question: '¿Cuáles son los métodos de pago disponibles?',
                answer:
                  'Aceptamos tarjetas de crédito, débito, transferencias bancarias y pagos en efectivo contra entrega según tu ubicación.',
              },
              {
                question: '¿Cuánto tiempo tarda el envío?',
                answer:
                  'El tiempo de entrega varía según tu ubicación. Generalmente los pedidos se entregan entre 3 a 7 días hábiles.',
              },
            ],
            shipping_info:
              'Realizamos envíos a todo el país. El tiempo de entrega varía según tu ubicación, generalmente entre 3 a 7 días hábiles. Puedes verificar el estado de tu pedido en la sección "Mis Pedidos" de tu cuenta.',
            returns_info:
              'Si no estás satisfecho con tu compra, puedes solicitar una devolución dentro de los 30 días posteriores a la recepción. Ten en cuenta que si tu pedido ya está en camino, no es posible cancelarlo. Deberás esperar a recibirlo para luego procesar la devolución contactando a nuestro equipo de soporte.',
          },
          social: {
            facebook: { username: '', url: '' },
            instagram: { username: '', url: '' },
            tiktok: { username: '', url: '' },
          },
        },
      },
      description: 'Configuración por defecto de e-commerce',
      is_system: true,
    },

    // ===== USER SETTINGS TEMPLATE (UNIFICADO) =====
    {
      template_name: 'user_settings_default',
      configuration_type: 'user_settings',
      template_data: {
        panel_ui: {
          ORG_ADMIN: {
            dashboard: true,
            stores: true,
            users: true,
            domains: true,
            audit: true,
            roles: true,
            settings_roles: true,
            settings: true,
            settings_operations: true,
            settings_application: true,
            settings_payment_methods: true,
            settings_operating_scope: true,
            settings_fiscal_scope: true,
            settings_fiscal_management: true,
            accounting: true,
            accounting_chart_of_accounts: true,
            accounting_journal_entries: true,
            accounting_fiscal_periods: true,
            accounting_account_mappings: true,
            inventory: true,
            inventory_locations: true,
            inventory_movements: true,
            inventory_suppliers: true,
            inventory_transfers: true,
            inventory_adjustments: true,
            inventory_stock_levels: true,
            reports: true,
            reports_sales: true,
            reports_inventory: true,
            reports_financial: true,
            purchase_orders: true,
            payroll: true,
          },
          STORE_ADMIN: {
            dashboard: true,
            pos: true,
            products: true,
            products_list: true,
            products_categories: true,
            products_brands: true,
            products_option_groups: true,
            ecommerce: true,
            orders: true,
            orders_sales: true,
            orders_purchase_orders: true,
            orders_quotations: true,
            orders_layaway: true,
            orders_reservations: true,
            orders_dispatch_notes: true,
            inventory: true,
            inventory_pop: true,
            inventory_adjustments: true,
            inventory_locations: true,
            inventory_suppliers: true,
            inventory_movements: true,
            inventory_transfers: true,
            customers: true,
            customers_all: true,
            customers_reviews: true,
            customers_data_collection: true,
            marketing: true,
            marketing_promotions: true,
            marketing_coupons: true,
            marketing_loyalty: true,
            marketing_anuncios: true,
            marketing_social_sales: true,
            analytics: true,
            analytics_sales: true,
            analytics_purchases: true,
            analytics_reviews: true,
            analytics_overview: true,
            analytics_inventory: true,
            analytics_products: true,
            analytics_customers: true,
            analytics_financial: true,
            analytics_dispatch: true,
            expenses: true,
            reports: true,
            reports_dispatch: true,
            invoicing: true,
            invoicing_invoices: true,
            invoicing_resolutions: true,
            invoicing_dian_config: true,
            accounting: true,
            accounting_journal_entries: true,
            accounting_fiscal_periods: true,
            accounting_chart_of_accounts: true,
            accounting_account_mappings: true,
            accounting_flows_dashboard: true,
            cartera_dashboard: true,
            cartera_receivables: true,
            cartera_payables: true,
            cartera_aging: true,
            payroll: true,
            payroll_employees: true,
            payroll_runs: true,
            payroll_settlements: true,
            payroll_advances: true,
            payroll_settings: true,
            settings: true,
            settings_general: true,
            settings_payments: true,
            settings_appearance: true,
            settings_security: true,
            settings_domains: true,
            settings_shipping: true,
            settings_legal_documents: true,
            settings_support: true,
            settings_users: true,
            settings_roles: true,
            settings_cash_registers: true,
            settings_imports: true,
            settings_fiscal_management: true,
            accounting_withholding_tax: true,
            accounting_exogenous: true,
            taxes_ica: true,
            help: true,
            help_support: true,
            help_center: true,
            // PQRs (Peticiones, Quejas y Reclamos) — child of `help`.
            // Keep in sync with PANEL_UI_FALLBACK.STORE_ADMIN.help_pqrs
            // and default-store-settings.ts.panel_ui.STORE_ADMIN.help_pqrs.
            help_pqrs: true,
          },
          STORE_ECOMMERCE: {
            profile: true,
            history: true,
            dashboard: true,
            favorites: true,
            orders: true,
            settings: true,
          },
          VENDIX_LANDING: {},
        },
        preferences: {
          language: 'es',
          theme: 'default',
        },
      },
      description:
        'Unified default panel UI configuration for all users - all app_types included',
      is_system: true,
    },
  ];

  // Create-only: never overwrite an existing template (user edits preserved).
  let created = 0;
  let skipped = 0;

  for (const template of templates) {
    const existing = await client.default_templates.findUnique({
      where: { template_name: template.template_name },
      select: { id: true },
    });

    if (existing) {
      skipped++;
      continue;
    }

    await client.default_templates.create({
      data: {
        template_name: template.template_name,
        configuration_type: template.configuration_type as any,
        template_data: template.template_data as any,
        description: template.description,
        is_active: true,
        is_system: template.is_system,
      },
    });
    created++;
  }

  console.log(
    `✅ Default templates seeded: ${created} created, ${skipped} skipped (preserved user config)`,
  );

  return { created, skipped };
}
