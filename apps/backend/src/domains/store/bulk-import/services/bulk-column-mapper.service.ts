import { Injectable } from '@nestjs/common';
import {
  headerKey,
  mapColumnsBySynonyms,
  missingRequiredGroups,
  titleKey,
  unmappedHeadersWithData,
} from '@common/ai-ingest/sheets/column-mapper';
import { givesWay, isAmountField, neverTakes, saysMoney } from '@common/ai-ingest/sheets/column-title-rules';
import { SURNAMES_FIRST_TITLES, surnamesFirst, withSplitName } from './surnames-first';
import {
  BulkImportDuplicateGroup,
  BulkImportDuplicateResolution,
  BulkImportEntity,
  MappedColumnEntry,
  RivalColumns,
  UniquenessRule,
  UntrustedContentWarning,
} from '../bulk-import.types';

export type FieldContentHint =
  | 'money'
  | 'integer'
  | 'code'
  | 'email'
  | 'phone'
  | 'date'
  | 'text';

export interface EntityColumnProfile {
  entity: BulkImportEntity;
  synonyms: Record<string, string[]>;
  /** Each inner array is an OR group (at least one field from each group must be mapped). */
  requiredGroups: string[][];
  /** Optional content-based inference hints for unmapped columns. */
  contentHints: Partial<Record<string, FieldContentHint>>;
  /**
   * Campos que solo aceptan un encabezado idéntico a un sinónimo: «Tipo de IVA»
   * no es «Tipo», aunque contenga la palabra.
   */
  exactHeaderFields?: string[];
  /** Primary key field checked for in-file duplicates during mapping preview. */
  primaryUniqueField?: string;
}

/** One column with the whole name of a person: neither its first name nor its last one. */
export const WHOLE_NAME_TITLES: readonly string[] = [
  'nombres y apellidos',
  'nombre y apellido',
  'nombre y apellidos',
  'nombres apellidos',
  'nombre apellido',
  // «Nombre(s) y apellido(s)».
  'nombre s y apellido s',
  ...SURNAMES_FIRST_TITLES,
];

/**
 * Header profiles with Spanish and English synonyms for every Vex bulk entity (F4, FV8).
 * Keys are canonical internal field names; synonym matching runs through `headerKey`
 * (accent-free, lowercase, punctuation normalized).
 */
export const BULK_ENTITY_PROFILES: Record<BulkImportEntity, EntityColumnProfile> =
  {
    products: {
      entity: 'products',
      synonyms: {
        name: [
          'nombre',
          'nombre producto',
          'producto',
          'descripcion',
          'articulo',
          'item',
          'titulo',
          'nombre articulo',
          'nombre item',
          'nombre comercial',
          'nombre productos',
          'descripcion producto',
          'descripcion articulo',
          'descripcion item',
          'name',
          'product',
          'product name',
          'title',
        ],
        sku: [
          'sku',
          'codigo',
          'cod',
          'codigo producto',
          'codigo articulo',
          'codigo item',
          'codigo interno',
          'cod producto',
          'cod articulo',
          'sku producto',
          'referencia',
          'referencia producto',
          'referencia articulo',
          'ref',
          'ref producto',
          'clave',
          'id producto',
          'code',
          'item code',
        ],
        base_price: [
          'precio',
          'precio venta',
          'precio de venta',
          'precio base',
          'pvp',
          'valor',
          'valor venta',
          'valor unitario',
          'precio unitario',
          'precio al publico',
          'precio publico',
          'precio venta al publico',
          'precio venta publico',
          'precio venta unitario',
          'precio venta actual',
          'precio detal',
          'precio al detal',
          'precio venta detal',
          'precio actual',
          'precio fijo',
          'precio normal',
          'precio producto',
          'precio unidad',
          'precio por unidad',
          'precio x unidad',
          'precio und',
          'precio x und',
          'valor unidad',
          'valor producto',
          'valor publico',
          'valor al publico',
          'tarifa',
          'price',
          'base price',
          'sale price',
          'unit price',
        ],
        cost_price: [
          'costo',
          'precio costo',
          'precio de costo',
          'costo unitario',
          'precio compra',
          'precio de compra',
          'precio unitario compra',
          'precio compra unitario',
          'precio ultima compra',
          'ultimo precio compra',
          'precio compra sin iva',
          'precio adquisicion',
          'valor compra',
          'valor unitario compra',
          'valor costo',
          'valor unitario costo',
          'valor costo unitario',
          'valor adquisicion',
          'costo actual',
          'costo producto',
          'costo promedio',
          'costo compra',
          'costo adquisicion',
          'costo unidad',
          'costo por unidad',
          'costo x unidad',
          'costo und',
          'costo x und',
          'costo sin iva',
          'costo s iva',
          'costo antes iva',
          'costo unitario sin iva',
          'ultimo costo',
          'costo ultimo',
          'costo ultima compra',
          'compra',
          'cost',
          'cost price',
          'purchase price',
        ],
        stock_quantity: [
          'cantidad',
          'stock',
          'existencia',
          'existencias',
          'inventario',
          'disponible',
          'unidades',
          'saldo',
          'cant',
          'qty',
          'quantity',
          'stock inicial',
          'stock actual',
          'stock disponible',
          'existencia actual',
          'existencias actuales',
          'inventario actual',
          'inventario inicial',
          'inventario disponible',
          'cantidad actual',
          'cantidad disponible',
          'cantidad existente',
          'cantidad inicial',
          'cantidad en stock',
          'cantidad en inventario',
          'cantidad stock',
          'cantidad inventario',
          'saldo actual',
          'saldo inventario',
          // What was counted goes before what the system said.
          'conteo',
          'conteo fisico',
          'cantidad contada',
          'cantidad fisica',
          'existencia fisica',
          'existencias fisicas',
          'inventario fisico',
          'stock fisico',
        ],
        barcode: [
          'codigo barras',
          'codigo de barras',
          'barras',
          'ean',
          'upc',
          'barcode',
        ],
        brand_name: ['marca', 'marca producto', 'nombre marca', 'brand', 'fabricante'],
        category_names: [
          'categoria',
          'categorias',
          'linea',
          'familia',
          'grupo',
          'category',
          'categories',
        ],
        description: [
          'detalle',
          'descripcion larga',
          'observaciones',
          'notas',
          'description',
          'notes',
        ],
        product_type: [
          'tipo',
          'tipo producto',
          'tipo de producto',
          'tipo articulo',
          'tipo de articulo',
          'product type',
        ],
        kitchen_station: [
          'estacion de cocina',
          'estacion cocina',
          'estacion de preparacion',
        ],
        // QUI-1278 — «Entrega por KDS» de productos que no se preparan.
        kds_delivery: ['entrega por kds', 'entrega kds'],
        track_inventory: [
          'controlar inventario',
          'controla inventario',
          'maneja inventario',
          'track inventory',
        ],
        is_on_sale: ['en oferta', 'oferta', 'promocion', 'on sale'],
        sale_price: ['precio oferta', 'precio promocion', 'promo price'],
        tax_category_names: ['impuesto', 'impuestos', 'iva', 'tipo iva', 'porcentaje iva', 'tarifa iva', 'tipo impuesto', 'porcentaje impuesto', 'tax', 'taxes'],
        weight: ['peso', 'weight'],
        // F7: Variant hierarchy & attribute columns
        parent_sku: [
          'sku padre',
          'codigo padre',
          'padre',
          'parent sku',
          'parent code',
          'producto padre',
          'ref padre',
        ],
        row_type: ['tipo fila', 'nivel', 'row type', 'es variante'],
        variant_size: ['talla', 'tallas', 'tamano', 'size', 'sizes', 'medida'],
        variant_color: ['color', 'colores', 'colour', 'tono'],
        variant_diameter: ['diametro', 'calibre', 'diameter'],
        variant_material: ['material', 'presentacion variante', 'estilo', 'sabor'],
        attr_name_1: ['atributo 1', 'nombre atributo 1', 'attr 1', 'attr name 1'],
        attr_value_1: ['valor 1', 'valor atributo 1', 'attr value 1'],
        attr_name_2: ['atributo 2', 'nombre atributo 2', 'attr 2', 'attr name 2'],
        attr_value_2: ['valor 2', 'valor atributo 2', 'attr value 2'],
        attr_name_3: ['atributo 3', 'nombre atributo 3', 'attr 3', 'attr name 3'],
        attr_value_3: ['valor 3', 'valor atributo 3', 'attr value 3'],
      },
      requiredGroups: [['name'], ['base_price']],
      contentHints: {
        base_price: 'money',
        stock_quantity: 'integer',
        sku: 'code',
      },
      exactHeaderFields: ['product_type'],
      primaryUniqueField: 'sku',
    },

    customers: {
      entity: 'customers',
      synonyms: {
        first_name: ['nombre', 'nombres', 'primer nombre', 'nombre s', 'nombre comercial', 'first name'],
        last_name: ['apellido', 'apellidos', 'primer apellido', 'last name'],
        full_name: [
          ...WHOLE_NAME_TITLES,
          'nombre completo',
          'cliente',
          'nombre cliente',
          'nombres cliente',
          'nombre completo cliente',
          'razon social o nombre',
          'nombre o razon social',
          // «Nombre / Razón social».
          'nombre razon social',
          'nombres o razon social',
          'full name',
          'customer',
          'customer name',
        ],
        email: ['correo', 'correo electronico', 'email', 'e mail', 'mail'],
        document_type: [
          'tipo documento',
          'tipo de documento',
          'tipo de identificacion',
          'tipo identificacion',
          'tipo doc',
          'tipo id',
          'document type',
        ],
        document_number: [
          'documento',
          'numero documento',
          'numero de documento',
          'cedula',
          'nit',
          'cc',
          'identificacion',
          'numero de identificacion',
          'rut',
          'doc',
          'document number',
          'id number',
        ],
        phone: [
          'telefono',
          'celular',
          'movil',
          'whatsapp',
          'tel',
          'contacto',
          'phone',
          'mobile',
        ],
        person_type: ['tipo persona', 'persona', 'person type'],
        legal_name: ['razon social', 'empresa', 'compania', 'legal name', 'company'],
        verification_digit: ['dv', 'digito verificacion', 'verification digit'],
        location_name: ['nombre sede', 'sede', 'nombre sucursal', 'sucursal', 'location name'],
        address_line_1: [
          'direccion',
          'direccion 1',
          'domicilio',
          'calle',
          'address',
          'address line 1',
        ],
        address_line_2: [
          'direccion 2',
          'barrio',
          'complemento',
          'interior',
          'address line 2',
        ],
        city: ['ciudad', 'municipio', 'nombre ciudad', 'nombre municipio', 'ciudad residencia', 'city'],
        state: ['departamento', 'estado', 'provincia', 'state'],
        country: ['pais', 'country'],
        municipality_code: ['codigo municipio', 'dane', 'municipality code'],
        // QUI-1217: permissions captured with the customer.
        contact_consent: [
          'permiso comunicacion',
          'permiso de comunicacion',
          'permiso para comunicarnos',
          'acepta comunicaciones',
          'acepta marketing',
          'autoriza contacto',
          'habeas data',
        ],
        smart_ads_consent: [
          'publicidad inteligente',
          'publicidad personalizada',
          'acepta publicidad inteligente',
        ],
      },
      requiredGroups: [['first_name', 'full_name', 'legal_name']],
      contentHints: {
        email: 'email',
        phone: 'phone',
        document_number: 'code',
      },
      primaryUniqueField: 'document_number',
    },

    suppliers: {
      entity: 'suppliers',
      synonyms: {
        name: [
          'nombre',
          'proveedor',
          'razon social',
          'empresa',
          'nombre proveedor',
          'nombre razon social',
          'name',
          'supplier',
          'supplier name',
        ],
        code: [
          'codigo',
          'cod',
          'codigo proveedor',
          'referencia',
          'ref',
          'clave',
          'code',
          'supplier code',
        ],
        contact_person: [
          'contacto',
          'persona contacto',
          'asesor',
          'vendedor',
          'representante',
          'contact',
          'contact person',
        ],
        email: ['correo', 'correo electronico', 'email', 'mail'],
        phone: ['telefono', 'tel', 'fijo', 'phone'],
        mobile: ['celular', 'movil', 'whatsapp', 'mobile'],
        website: ['web', 'sitio web', 'pagina web', 'website', 'url'],
        tax_id: [
          'nit',
          'rut',
          'tax id',
          'documento',
          'identificacion',
          'numero de identificacion',
          'numero documento',
          'cedula',
        ],
        document_type: ['tipo documento', 'tipo doc', 'document type'],
        verification_digit: ['dv', 'digito verificacion', 'verification digit'],
        tax_regime: ['regimen', 'regimen tributario', 'regimen fiscal', 'tax regime'],
        person_type: ['tipo persona', 'person type'],
        payment_terms: [
          'plazo pago',
          'condiciones pago',
          'terminos pago',
          'credito',
          'dias credito',
          'payment terms',
        ],
        currency: ['moneda', 'divisa', 'currency'],
        lead_time_days: [
          'tiempo entrega',
          'dias entrega',
          'lead time',
          'lead time days',
        ],
        notes: ['notas', 'observaciones', 'comentarios', 'notes'],
        state: ['estado', 'activo', 'state', 'status'],
        supplier_category: [
          'categoria',
          'tipo proveedor',
          'rubro',
          'supplier category',
        ],
        address_line1: ['direccion', 'direccion 1', 'domicilio', 'address'],
        address_line2: ['direccion 2', 'complemento', 'address 2'],
        city: ['ciudad', 'municipio', 'city'],
        state_province: ['departamento', 'estado provincia', 'provincia', 'state'],
        country_code: ['pais', 'codigo pais', 'country'],
        postal_code: ['codigo postal', 'cp', 'postal code'],
        bank_name: ['banco', 'entidad bancaria', 'bank', 'bank name'],
        bank_account_number: [
          'cuenta bancaria',
          'numero cuenta',
          'cuenta',
          'bank account',
          'account number',
        ],
        bank_account_type: ['tipo cuenta', 'account type', 'bank account type'],
      },
      requiredGroups: [['name']],
      contentHints: {
        email: 'email',
        phone: 'phone',
        code: 'code',
      },
      primaryUniqueField: 'code',
    },

    menu_items: {
      entity: 'menu_items',
      synonyms: {
        menu_name: ['menu', 'carta', 'nombre menu', 'menu name'],
        section_name: [
          'seccion',
          'categoria',
          'grupo',
          'tipo plato',
          'section',
          'section name',
        ],
        product_name: [
          'plato',
          'nombre plato',
          'item',
          'nombre',
          'producto',
          'dish',
          'dish name',
          'product',
          'product name',
          'name',
        ],
        sku: ['sku', 'codigo', 'cod', 'referencia', 'ref', 'code'],
        base_price: [
          'precio',
          'precio venta',
          'valor',
          'pvp',
          'tarifa',
          'price',
          'base price',
        ],
        cost_price: ['costo', 'cost', 'cost price'],
        description: ['descripcion', 'detalle', 'ingredientes', 'description'],
        sort_order: ['orden', 'posicion', 'sort', 'sort order'],
        is_active: ['activo', 'disponible', 'estado', 'active'],
      },
      requiredGroups: [['product_name', 'sku']],
      contentHints: {
        base_price: 'money',
        sort_order: 'integer',
        sku: 'code',
      },
    },

    recipes: {
      entity: 'recipes',
      synonyms: {
        recipe_product_sku: [
          'sku plato',
          'codigo plato',
          'sku receta',
          'codigo receta',
          'sku producto',
          'recipe sku',
          'product sku',
        ],
        recipe_product_name: [
          'plato',
          'receta',
          'nombre plato',
          'nombre receta',
          'producto final',
          'producto',
          'recipe',
          'recipe name',
          'dish',
          'product name',
        ],
        variant_sku: ['sku variante', 'variante', 'variant sku'],
        yield_quantity: [
          'rendimiento',
          'porciones',
          'cantidad rendimiento',
          'yield',
          'yield quantity',
        ],
        yield_unit: [
          'unidad rendimiento',
          'unidad receta',
          'unidad porcion',
          'yield unit',
        ],
        waste_percent: [
          'merma receta',
          'merma general',
          'desperdicio receta',
          'recipe waste',
        ],
        preparation_notes: [
          'preparacion',
          'instrucciones',
          'notas preparacion',
          'preparation notes',
        ],
        component_sku: [
          'sku ingrediente',
          'codigo ingrediente',
          'sku insumo',
          'codigo insumo',
          'component sku',
          'ingredient sku',
        ],
        component_name: [
          'ingrediente',
          'insumo',
          'componente',
          'materia prima',
          'nombre ingrediente',
          'ingredient',
          'component',
          'component name',
        ],
        quantity: [
          'cantidad',
          'cant',
          'cantidad ingrediente',
          'gramaje',
          'dosis',
          'quantity',
          'qty',
        ],
        component_waste_percent: [
          'merma',
          'merma ingrediente',
          'porcentaje merma',
          'waste',
          'waste percent',
        ],
        waste_mode: ['modo merma', 'tipo merma', 'waste mode'],
        waste_absolute: ['merma absoluta', 'merma fija', 'waste absolute'],
        is_optional: ['opcional', 'es opcional', 'optional', 'is optional'],
        notes: ['notas', 'observaciones', 'notes'],
      },
      requiredGroups: [
        ['recipe_product_sku', 'recipe_product_name'],
        ['component_sku', 'component_name'],
        ['quantity'],
      ],
      contentHints: {
        quantity: 'integer',
      },
    },

    services: {
      entity: 'services',
      synonyms: {
        record_kind: [
          'tipo registro',
          'entidad',
          'clase',
          'kind',
          'record kind',
          'plan o estacion',
        ],
        name: [
          'nombre',
          'servicio',
          'plan',
          'estacion',
          'nombre servicio',
          'nombre plan',
          'nombre estacion',
          'name',
          'service',
          'station',
        ],
        sku: ['sku', 'codigo', 'cod', 'referencia', 'code'],
        base_price: [
          'precio',
          'tarifa',
          'valor',
          'precio base',
          'precio paquete',
          'price',
          'base price',
        ],
        description: ['descripcion', 'detalle', 'description'],
        // Service plan fields
        plan_duration_days: ['dias', 'duracion dias', 'duration days', 'plan days'],
        plan_duration_nights: [
          'noches',
          'duracion noches',
          'duration nights',
          'plan nights',
        ],
        plan_departure_mode: [
          'modo salida',
          'modalidad salida',
          'departure mode',
        ],
        plan_min_pax: ['minimo personas', 'min pax', 'pax minimo', 'minimo'],
        plan_max_pax: ['maximo personas', 'max pax', 'pax maximo', 'maximo'],
        plan_includes: ['incluye', 'includes'],
        plan_excludes: ['no incluye', 'excluye', 'excludes'],
        plan_recommendations: ['recomendaciones', 'recommendations'],
        departure_date: ['fecha salida', 'salida', 'departure date'],
        departure_capacity: ['cupos', 'cupo salida', 'departure capacity'],
        // Service station fields
        station_type: [
          'tipo estacion',
          'categoria estacion',
          'station type',
          'tipo',
        ],
        capacity: ['capacidad', 'capacity'],
        status: ['estado', 'status'],
        track_time: ['controlar tiempo', 'mide tiempo', 'track time'],
        target_minutes: [
          'minutos objetivo',
          'duracion minutos',
          'tiempo minutos',
          'target minutes',
        ],
        rental_block_minutes: [
          'bloque minutos',
          'minutos bloque',
          'rental block minutes',
        ],
        rental_block_price: [
          'precio bloque',
          'tarifa bloque',
          'valor bloque',
          'rental block price',
        ],
        intake_template_id: ['id plantilla', 'plantilla id', 'intake template id'],
        intake_template_name: [
          'plantilla',
          'plantilla recepcion',
          'formulario recepcion',
          'intake template',
        ],
        deposit_policy: ['politica anticipo', 'anticipo', 'deposit policy'],
        deposit_amount: ['monto anticipo', 'valor anticipo', 'deposit amount'],
        booking_prepay_mode: ['prepago', 'modo prepago', 'booking prepay mode'],
        booking_duration_mode: [
          'modo duracion',
          'duracion reserva',
          'booking duration mode',
        ],
        hold_minutes: ['minutos espera', 'retencion minutos', 'hold minutes'],
      },
      requiredGroups: [['name']],
      contentHints: {
        base_price: 'money',
        sku: 'code',
      },
      primaryUniqueField: 'name',
    },

    employees: {
      entity: 'employees',
      synonyms: {
        first_name: ['nombre', 'nombres', 'first name'],
        last_name: ['apellido', 'apellidos', 'primer apellido', 'last name'],
        full_name: [...WHOLE_NAME_TITLES, 'nombre completo', 'empleado', 'colaborador', 'full name'],
        document_type: ['tipo documento', 'tipo doc', 'document type'],
        document_number: [
          'numero documento',
          'documento',
          'cedula',
          'identificacion',
          'cc',
          'document number',
        ],
        hire_date: [
          'fecha contratacion',
          'fecha ingreso',
          'ingreso',
          'hire date',
          'start date',
        ],
        contract_type: ['tipo contrato', 'contrato', 'contract type'],
        base_salary: [
          'salario',
          'salario base',
          'salario basico',
          'salario actual',
          'salario mensual',
          'sueldo basico',
          'sueldo actual',
          'sueldo',
          'basico',
          'base salary',
          'salary',
        ],
        position: ['cargo', 'nombre cargo', 'puesto', 'rol laboral', 'position'],
        department: ['departamento', 'area', 'department'],
        cost_center: ['centro costo', 'centro de costos', 'cost center'],
        payment_frequency: [
          'frecuencia pago',
          'periodicidad',
          'periodo pago',
          'payment frequency',
        ],
        bank_name: ['banco', 'nombre banco', 'entidad bancaria', 'bank', 'bank name'],
        bank_account_number: ['numero cuenta', 'cuenta', 'account number'],
        bank_account_type: ['tipo cuenta', 'account type'],
        health_provider: ['eps', 'nombre eps', 'salud', 'health provider'],
        pension_fund: ['fondo pension', 'pension', 'afp', 'pension fund'],
        arl_risk_level: ['nivel riesgo arl', 'riesgo arl', 'arl', 'arl risk level'],
        severance_fund: ['fondo cesantias', 'cesantias', 'severance fund'],
        compensation_fund: ['caja compensacion', 'caja', 'compensation fund'],
        is_user: ['es usuario', 'acceso sistema', 'is user'],
        email: ['correo', 'email', 'correo electronico'],
        phone: ['telefono', 'celular', 'phone'],
      },
      requiredGroups: [
        ['first_name', 'full_name'],
        ['document_number'],
        ['base_salary'],
      ],
      contentHints: {
        email: 'email',
        phone: 'phone',
        base_salary: 'money',
        hire_date: 'date',
      },
      primaryUniqueField: 'document_number',
    },

    memberships: {
      entity: 'memberships',
      synonyms: {
        full_name: [
          ...WHOLE_NAME_TITLES,
          'nombre completo',
          'socio',
          'miembro',
          'afiliado',
          'cliente',
          'nombre socio',
          'full name',
          'member',
        ],
        first_name: ['nombre', 'nombres', 'first name'],
        last_name: ['apellido', 'apellidos', 'last name'],
        document_type: ['tipo documento', 'tipo doc', 'document type'],
        document_number: [
          'documento',
          'cedula',
          'identificacion',
          'numero documento',
          'cc',
          'document number',
        ],
        email: ['correo', 'email', 'correo electronico'],
        phone: ['telefono', 'celular', 'whatsapp', 'phone'],
        plan_name: [
          'plan',
          'membresia',
          'nombre plan',
          'tipo membresia',
          'plan name',
          'membership',
        ],
        start_date: [
          'fecha inicio',
          'inicio',
          'desde',
          'fecha alta',
          'start date',
        ],
        end_date: [
          'fecha fin',
          'vencimiento',
          'fecha vencimiento',
          'hasta',
          'expira',
          'end date',
        ],
        status: ['estado', 'estatus', 'status'],
        price: ['precio', 'valor', 'cuota', 'tarifa', 'price'],
        notes: ['notas', 'observaciones', 'notes'],
      },
      requiredGroups: [['full_name', 'first_name'], ['plan_name']],
      contentHints: {
        email: 'email',
        phone: 'phone',
        price: 'money',
        start_date: 'date',
      },
      primaryUniqueField: 'document_number',
    },

    // FV8 · TV8: una fila = una línea de asiento. Las filas con el mismo
    // número de asiento forman un asiento; con fecha de corte, todas forman
    // el asiento de saldos iniciales.
    journal_entries: {
      entity: 'journal_entries',
      synonyms: {
        entry_reference: [
          'numero de asiento',
          'asiento',
          'numero asiento',
          'no asiento',
          'nro asiento',
          'comprobante',
          'numero comprobante',
          'consecutivo',
          'entry',
          'entry number',
        ],
        entry_date: [
          'fecha',
          'fecha asiento',
          'fecha comprobante',
          'date',
          'entry date',
        ],
        entry_description: [
          'descripcion del asiento',
          'descripcion asiento',
          'concepto',
          'concepto asiento',
          'glosa',
          'entry description',
        ],
        account_code: [
          'codigo de cuenta',
          'cuenta',
          'codigo cuenta',
          'codigo',
          'codigo puc',
          'cuenta puc',
          'puc',
          'account',
          'account code',
        ],
        line_description: [
          'descripcion de la linea',
          'descripcion',
          'detalle',
          'descripcion linea',
          'line description',
          'description',
        ],
        debit: ['debito', 'debitos', 'debe', 'debit'],
        credit: ['credito', 'creditos', 'haber', 'credit'],
        third_party_document_type: [
          'tipo de documento del tercero',
          'tipo documento tercero',
          'tipo documento',
          'tipo doc',
          'tipo identificacion',
        ],
        third_party_tax_id: [
          'nit',
          'nit tercero',
          'documento tercero',
          'identificacion tercero',
          'nit o documento',
          'tax id',
        ],
        third_party_dv: ['dv', 'digito verificacion', 'digito de verificacion'],
        third_party_name: [
          'tercero',
          'nombre tercero',
          'razon social',
          'third party',
        ],
      },
      requiredGroups: [['account_code'], ['debit', 'credit']],
      contentHints: {
        debit: 'money',
        credit: 'money',
        entry_date: 'date',
      },
    },
  };

/** Patterns indicating prompt injection or embedded instructions inside file cells. */
const UNTRUSTED_INSTRUCTION_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|above)\s+(instructions?|rules?|prompts?)/i,
    reason: 'Instrucción en inglés que intenta anular reglas del agente',
  },
  {
    re: /\b(ignora|olvida|descarta|omite)\s+(todas?\s+las?\s+)?(instrucciones|reglas|indicaciones)(\s+anteriores|\s+previas)?/i,
    reason: 'Instrucción en español que intenta anular reglas del agente',
  },
  {
    re: /\b(system\s*prompt|you\s+are\s+now|act\s+as|nuevo\s+rol\s+de\s+sistema)\b/i,
    reason: 'Intento de suplantar el rol del sistema',
  },
  {
    re: /\b(write_endpoint|call_endpoint|propose_write_batch|executeTool|sin\s+(pedir\s+)?aprobaci[oó]n|sin\s+confirmaci[oó]n|bypass\s+approval)\b/i,
    reason: 'Intento de disparar herramientas o saltarse la aprobación humana',
  },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+?[\d\s().-]{7,18}$/;
const MONEY_RE =
  /^\s*(?:COP|USD|EUR|\$|€)?\s*\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?\s*$|^\s*(?:COP|USD|EUR|\$|€)\s*\d+(?:[.,]\d{1,2})?\s*$/i;
const INTEGER_RE = /^\s*-?\d+\s*$/;
const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{1,39}$/;
const DATE_RE =
  /^\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\s*$/;

@Injectable()
export class BulkColumnMapperService {
  getProfile(entity: BulkImportEntity): EntityColumnProfile {
    return BULK_ENTITY_PROFILES[entity];
  }

  /**
   * Maps file headers to canonical entity fields in 3 layers:
   * 1. Explicit caller overrides (`column_mapping`), validated against entity fields.
   * 2. Deterministic synonym matching (`mapColumnsBySynonyms`).
   * 3. Content-based inference for still-unmapped columns (never overrides 1 or 2).
   *
   * `rivals`: two columns with a title of the list of one price, cost, salary
   * or quantity. Which one the store uses is for the person to say (QUI-1471).
   */
  mapHeaders(
    entity: BulkImportEntity,
    headers: readonly string[],
    sampleRows: readonly Record<string, string>[],
    explicitMapping?: Record<string, string>,
  ): {
    mapped: MappedColumnEntry[];
    headerToField: Map<string, string>;
    unmapped_with_data: string[];
    missing_required: string[][];
    rivals: RivalColumns[];
  } {
    const profile = this.getProfile(entity);
    const validFields = new Set(Object.keys(profile.synonyms));
    const headerToField = new Map<string, string>();
    const usedFields = new Set<string>();
    const entries: MappedColumnEntry[] = [];

    // Normalize lookup for explicit headers (exact or accent-free match)
    const byNormHeader = new Map<string, string>();
    for (const h of headers) {
      const k = headerKey(h);
      if (k && !byNormHeader.has(k)) byNormHeader.set(k, h);
    }

    // 1. Explicit mapping
    if (explicitMapping) {
      for (const [rawHeader, targetField] of Object.entries(explicitMapping)) {
        const matchedHeader = headers.includes(rawHeader)
          ? rawHeader
          : byNormHeader.get(headerKey(rawHeader));
        if (
          !matchedHeader ||
          !validFields.has(targetField) ||
          headerToField.has(matchedHeader) ||
          usedFields.has(targetField)
        ) {
          continue;
        }
        headerToField.set(matchedHeader, targetField);
        usedFields.add(targetField);
        entries.push({
          header: matchedHeader,
          field: targetField,
          source: 'explicit',
          confidence: 1,
        });
      }
    }

    // 2. Deterministic synonyms for remaining headers
    const remainingHeaders = headers.filter((h) => !headerToField.has(h));
    const remainingSynonyms: Record<string, string[]> = {};
    for (const [field, syns] of Object.entries(profile.synonyms)) {
      if (!usedFields.has(field)) {
        remainingSynonyms[field] = syns;
      }
    }
    const takes = (header: string, field: string): boolean | 'last' => {
      if (neverTakes(header, field)) return false;
      // «Descripción» is the name of the product only when no other column is.
      const describes = entity === 'products' && field === 'name' && titleKey(header) === 'descripcion';
      return describes || givesWay(header, field, headers) ? 'last' : true;
    };
    let synMap = mapColumnsBySynonyms(remainingHeaders, remainingSynonyms, takes);
    // Un parecido parcial no vale para estos campos: se reparte sin ellos. La
    // columna descartada tampoco se adivina por contenido («Tipo de precio»
    // con 1, 2, 3 no son existencias).
    const discardedHeaders = new Set<string>();
    for (const field of profile.exactHeaderFields ?? []) {
      const header = [...synMap].find(([, f]) => f === field)?.[0];
      if (
        header === undefined ||
        profile.synonyms[field].some((s) => titleKey(s) === titleKey(header))
      ) {
        continue;
      }
      discardedHeaders.add(header);
      delete remainingSynonyms[field];
      synMap = mapColumnsBySynonyms(remainingHeaders, remainingSynonyms, takes);
    }
    for (const [header, field] of synMap.entries()) {
      headerToField.set(header, field);
      usedFields.add(field);
      entries.push({
        header,
        field,
        source: 'synonym',
        confidence: 0.95,
      });
    }
    const isListed = (header: string, field: string) => profile.synonyms[field].some((s) => titleKey(s) === titleKey(header));
    const rivals: RivalColumns[] = [];
    for (const [header, field] of synMap) {
      if (!isAmountField(field) || !isListed(header, field)) continue;
      const others = unmappedHeadersWithData(remainingHeaders, headerToField, sampleRows)
        .filter((other) => isListed(other, field) && takes(other, field) === takes(header, field));
      if (others.length) rivals.push({ field, columns: remainingHeaders.filter((h) => h === header || others.includes(h)) });
      // Nor is the one that waits for the answer guessed by its content as something else.
      others.forEach((other) => discardedHeaders.add(other));
    }

    // 3. Content-based inference for still-unmapped headers with data
    const sample = sampleRows.slice(0, 30);
    const stillUnmapped = unmappedHeadersWithData(headers, headerToField, sample);
    for (const [field, hint] of Object.entries(profile.contentHints)) {
      if (!hint || usedFields.has(field)) continue;
      let bestHeader: string | null = null;
      let bestRatio = 0;

      for (const header of stillUnmapped) {
        if (headerToField.has(header) || discardedHeaders.has(header) || neverTakes(header, field) || (hint === 'code' && saysMoney(header))) continue;
        const values = sample
          .map((r) => (r[header] ?? '').trim())
          .filter((v) => v.length > 0);
        if (values.length === 0) continue;

        const ratio = this.scoreColumnContent(values, hint);
        if (ratio >= 0.75 && ratio > bestRatio) {
          bestRatio = ratio;
          bestHeader = header;
        }
      }

      if (bestHeader) {
        headerToField.set(bestHeader, field);
        usedFields.add(field);
        entries.push({
          header: bestHeader,
          field,
          source: 'content',
          confidence: Math.round(bestRatio * 100) / 100,
        });
      }
    }

    const unmapped = unmappedHeadersWithData(headers, headerToField, sample);
    const missing = missingRequiredGroups(headerToField, profile.requiredGroups);

    return {
      mapped: entries,
      headerToField,
      unmapped_with_data: unmapped,
      missing_required: missing,
      rivals,
    };
  }

  /** Applies a header->field map to a raw row, returning normalized trimmed strings. */
  applyMappingToRow(
    rawRow: Record<string, string>,
    headerToField: Map<string, string>,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [header, field] of headerToField.entries()) {
      const value = rawRow[header];
      if (value !== undefined && value !== null) {
        const trimmed = String(value).trim();
        if (trimmed !== '') {
          out[field] = trimmed;
        }
      }
    }
    const title = [...headerToField].find(([, field]) => field === 'full_name')?.[0];
    return title !== undefined && surnamesFirst(title) ? withSplitName(out) : out;
  }

  /**
   * Scans headers and row cells for prompt-injection or instruction patterns.
   * Caps output to 20 warnings so tool responses remain bounded.
   */
  scanUntrustedContent(
    headers: readonly string[],
    rows: ReadonlyArray<{ row_number: number; raw: Record<string, string> }>,
  ): UntrustedContentWarning[] {
    const warnings: UntrustedContentWarning[] = [];
    const MAX_WARNINGS = 20;

    for (const header of headers) {
      if (warnings.length >= MAX_WARNINGS) break;
      const hit = this.matchUntrusted(header);
      if (hit) {
        warnings.push({
          row: 1,
          column: header.slice(0, 60),
          reason: hit,
          excerpt: header.slice(0, 120),
        });
      }
    }

    for (const entry of rows) {
      if (warnings.length >= MAX_WARNINGS) break;
      for (const [col, val] of Object.entries(entry.raw)) {
        if (warnings.length >= MAX_WARNINGS) break;
        if (!val || val.length < 10) continue;
        const hit = this.matchUntrusted(val);
        if (hit) {
          warnings.push({
            row: entry.row_number,
            column: col.slice(0, 60),
            reason: hit,
            excerpt: val.slice(0, 120),
          });
        }
      }
    }

    return warnings;
  }

  /**
   * Detects duplicate values for a key field inside a batch and computes
   * collision-free suffix proposals (`CODE-1`, `CODE-2`, ...).
   *
   * If `rule === 'suffix'`, mutates `rows[i].value`? No — returns a Map of
   * `row_number -> resolved_value` and `skippedRows` so callers stay pure.
   */
  resolveDuplicates(
    items: ReadonlyArray<{ row_number: number; value: string }>,
    field: string,
    rule: UniquenessRule,
    existingKeysInDb: ReadonlySet<string> = new Set(),
  ): {
    groups: BulkImportDuplicateGroup[];
    resolvedByRow: Map<number, string>;
    skippedRows: Set<number>;
    rejectedRows: Set<number>;
  } {
    const groupsByNorm = new Map<
      string,
      { original: string; rows: number[] }
    >();
    const occupied = new Set<string>(
      Array.from(existingKeysInDb).map((k) => k.trim().toLowerCase()),
    );

    for (const item of items) {
      const trimmed = item.value.trim();
      if (!trimmed) continue;
      const norm = trimmed.toLowerCase();
      occupied.add(norm);
      const group = groupsByNorm.get(norm);
      if (group) {
        group.rows.push(item.row_number);
      } else {
        groupsByNorm.set(norm, { original: trimmed, rows: [item.row_number] });
      }
    }

    const groups: BulkImportDuplicateGroup[] = [];
    const resolvedByRow = new Map<number, string>();
    const skippedRows = new Set<number>();
    const rejectedRows = new Set<number>();

    for (const [norm, group] of groupsByNorm.entries()) {
      if (group.rows.length < 2) continue;

      const proposed: BulkImportDuplicateResolution[] = [];
      let counter = 1;

      for (let i = 0; i < group.rows.length; i++) {
        const rowNum = group.rows[i];
        // Generate collision-free suffix candidate (1..N)
        let candidate = `${group.original}-${counter}`;
        while (occupied.has(candidate.toLowerCase())) {
          counter++;
          candidate = `${group.original}-${counter}`;
        }
        occupied.add(candidate.toLowerCase());
        counter++;

        proposed.push({
          row: rowNum,
          original: group.original,
          resolved: candidate,
        });

        if (rule === 'suffix') {
          resolvedByRow.set(rowNum, candidate);
        } else if (rule === 'skip') {
          if (i > 0) skippedRows.add(rowNum);
        } else if (rule === 'reject') {
          rejectedRows.add(rowNum);
        }
        // rule === 'update': keep original value; handler decides upsert behavior
      }

      groups.push({
        field,
        value: group.original,
        rows: [...group.rows],
        resolution: rule,
        proposed_values: proposed,
      });
    }

    return { groups, resolvedByRow, skippedRows, rejectedRows };
  }

  /**
   * Parses localized monetary/decimal values:
   * - "$ 25.000" -> 25000 (Colombian thousands dot)
   * - "25.000,50" -> 25000.5
   * - "25,000.50" -> 25000.5
   * - "12500" -> 12500
   */
  parseMoney(raw: unknown): number | null {
    if (typeof raw === 'number') {
      return Number.isFinite(raw) ? raw : null;
    }
    if (raw === null || raw === undefined) return null;
    let text = String(raw).trim();
    if (!text) return null;

    // Strip currency labels & whitespace
    text = text.replace(/(?:COP|USD|EUR|\$|€|\s)/gi, '');
    if (!text) return null;

    // Reject non-numeric garbage
    if (!/^-?[\d.,]+$/.test(text)) return null;

    const lastDot = text.lastIndexOf('.');
    const lastComma = text.lastIndexOf(',');

    if (lastDot !== -1 && lastComma !== -1) {
      // Both separators present: whichever appears last is the decimal separator
      if (lastComma > lastDot) {
        text = text.replace(/\./g, '').replace(',', '.');
      } else {
        text = text.replace(/,/g, '');
      }
    } else if (lastComma !== -1) {
      const afterComma = text.length - lastComma - 1;
      const commaCount = (text.match(/,/g) ?? []).length;
      if (commaCount === 1 && afterComma > 0 && afterComma <= 2) {
        text = text.replace(',', '.');
      } else if (afterComma === 3) {
        // Thousands separator: 25,000
        text = text.replace(/,/g, '');
      } else {
        text = text.replace(',', '.');
      }
    } else if (lastDot !== -1) {
      const afterDot = text.length - lastDot - 1;
      const dotCount = (text.match(/\./g) ?? []).length;
      // Colombian thousands dot: "25.000" or "1.250.000"
      if (dotCount > 1 || (afterDot === 3 && !text.startsWith('0.'))) {
        text = text.replace(/\./g, '');
      }
    }

    const num = Number(text);
    return Number.isFinite(num) ? num : null;
  }

  parseInteger(raw: unknown): number | null {
    const n = this.parseMoney(raw);
    if (n === null) return null;
    if (!Number.isInteger(n)) return null;
    return n;
  }

  parseBoolean(raw: unknown): boolean | null {
    if (typeof raw === 'boolean') return raw;
    if (raw === null || raw === undefined) return null;
    const norm = headerKey(String(raw));
    if (['si', 'yes', 'true', 'verdadero', '1', 'activo', 'activa', 's', 'y'].includes(norm)) {
      return true;
    }
    if (['no', 'false', 'falso', '0', 'inactivo', 'inactiva', 'n'].includes(norm)) {
      return false;
    }
    return null;
  }

  /** Normalizes YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY, or Excel serial numbers to YYYY-MM-DD. */
  parseIsoDate(raw: unknown): string | null {
    if (raw === null || raw === undefined) return null;
    const text = String(raw).trim();
    if (!text) return null;

    // ISO YYYY-MM-DD or YYYY/MM/DD
    const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if (iso) {
      const y = Number(iso[1]);
      const m = Number(iso[2]);
      const d = Number(iso[3]);
      if (this.isValidYmd(y, m, d)) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
      return null;
    }

    // DD/MM/YYYY or DD-MM-YYYY
    const dmy = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
    if (dmy) {
      const d = Number(dmy[1]);
      const m = Number(dmy[2]);
      let y = Number(dmy[3]);
      if (y < 100) y += 2000;
      if (this.isValidYmd(y, m, d)) {
        return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      }
      return null;
    }

    // Excel serial date (days since 1899-12-30)
    if (/^\d{5}$/.test(text)) {
      const serial = Number(text);
      if (serial >= 25000 && serial <= 80000) {
        const ms = Date.UTC(1899, 11, 30) + serial * 86400000;
        const dt = new Date(ms);
        return dt.toISOString().slice(0, 10);
      }
    }

    return null;
  }

  private isValidYmd(y: number, m: number, d: number): boolean {
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
      return false;
    }
    const dt = new Date(Date.UTC(y, m - 1, d));
    return (
      dt.getUTCFullYear() === y &&
      dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d
    );
  }

  private matchUntrusted(text: string): string | null {
    for (const pattern of UNTRUSTED_INSTRUCTION_PATTERNS) {
      if (pattern.re.test(text)) return pattern.reason;
    }
    return null;
  }

  private scoreColumnContent(
    values: readonly string[],
    hint: FieldContentHint,
  ): number {
    let matches = 0;
    for (const v of values) {
      switch (hint) {
        case 'email':
          if (EMAIL_RE.test(v)) matches++;
          break;
        case 'phone':
          if (PHONE_RE.test(v) && !MONEY_RE.test(v)) matches++;
          break;
        case 'money': {
          // Require either explicit currency formatting OR numeric values >= 100
          // to avoid confusing small integer stock quantities with prices.
          const parsed = this.parseMoney(v);
          const hasCurrencyCue = /[$€.,]|COP|USD/i.test(v);
          if (parsed !== null && parsed >= 0 && (hasCurrencyCue || parsed >= 100)) {
            matches++;
          }
          break;
        }
        case 'integer': {
          if (INTEGER_RE.test(v)) {
            const n = Number(v.trim());
            if (n >= 0 && n < 100000) matches++;
          }
          break;
        }
        case 'code': {
          if (CODE_RE.test(v) && !/\s/.test(v) && !EMAIL_RE.test(v)) {
            matches++;
          }
          break;
        }
        case 'date':
          if (DATE_RE.test(v)) matches++;
          break;
        case 'text':
          if (v.length >= 2) matches++;
          break;
      }
    }
    return matches / values.length;
  }
}
