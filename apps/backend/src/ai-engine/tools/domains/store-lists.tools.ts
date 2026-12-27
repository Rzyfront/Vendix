import { ConflictException } from '@nestjs/common';
import slugify from 'slugify';
import { RegisteredTool } from '../interfaces/tool.interface';
import { ExpensesService } from '../../../domains/store/expenses/expenses.service';
import { CreateExpenseCategoryDto } from '../../../domains/store/expenses/dto/create-category.dto';
import { UpdateExpenseCategoryDto } from '../../../domains/store/expenses/dto/update-category.dto';
import { CashRegistersService } from '../../../domains/store/cash-registers/cash-registers.service';
import { CreateCashRegisterDto } from '../../../domains/store/cash-registers/dto/create-cash-register.dto';
import { UpdateCashRegisterDto } from '../../../domains/store/cash-registers/dto/update-cash-register.dto';
import { MembershipPlansService } from '../../../domains/store/membership-plans/membership-plans.service';
import {
  CreateMembershipPlanDto,
  UpdateMembershipPlanDto,
} from '../../../domains/store/membership-plans/dto';
import { CategoriesService } from '../../../domains/store/categories/categories.service';
import {
  CreateCategoryDto,
  UpdateCategoryDto,
} from '../../../domains/store/categories/dto';
import { BrandsService } from '../../../domains/store/brands/brands.service';
import {
  BrandState,
  CreateBrandDto,
  UpdateBrandDto,
} from '../../../domains/store/brands/dto';
import { CrmQuickRepliesService } from '../../../domains/store/customers/crm/quick-replies/crm-quick-replies.service';
import {
  CreateCrmQuickReplyDto,
  UpdateCrmQuickReplyDto,
} from '../../../domains/store/customers/crm/quick-replies/dto/crm-quick-replies.dto';
import { normalizeShortcut } from '../../../domains/store/customers/crm/quick-replies/crm-quick-replies.render';
import { MetadataFieldsService } from '../../../domains/store/metadata/metadata-fields.service';
import { CreateMetadataFieldDto } from '../../../domains/store/metadata/dto/create-metadata-field.dto';
import { UpdateMetadataFieldDto } from '../../../domains/store/metadata/dto/update-metadata-field.dto';
import { toPlanTaxBreakdown } from '../../../domains/store/membership-plans/utils/plan-charge.util';
import { toolErrorMessage } from '../tool-error-guide';
import { planChargeText } from './memberships.tools';
import { buildStoreListTools, CheckContext, ListValues, PlannedLine } from './store-list.factory';
import {
  active,
  allPages,
  amount,
  choice,
  color,
  description,
  flag,
  integer,
  location,
  money,
  nameField,
  SAVE_RULES,
  StoreListDeps,
  text,
} from './store-list.fields';

/**
 * Listas de operación de la tienda. Cada una declara sus datos y sus permisos;
 * tarjeta, apartados, relectura y Deshacer los pone `store-list.factory`.
 */

export function createExpenseCategoryTools(deps: {
  expensesService: ExpensesService;
}): RegisteredTool[] {
  const { expensesService } = deps;
  return buildStoreListTools({
    domain: 'expenses',
    one: 'categoría de gasto',
    many: 'categorías de gasto',
    feminine: true,
    load: () => expensesService.findAllCategories() as Promise<any[]>,
    name: (row) => row.name,
    read: {
      tool: 'list_expense_categories',
      description:
        'Lista las categorías de gasto (arriendo, servicios, nómina…) con su id, color y cuenta contable. Úsala para «¿qué categorías de gastos tengo?» o para saber el category_id antes de registrar un gasto. No la uses para ver los gastos registrados (list_expenses) ni las categorías de productos (list_categories). No tiene requisitos. Devuelve las categorías y cuántas hay.',
      permissions: ['store:expenses:read'],
      synonyms: ['categorías de gasto', 'tipos de gasto', 'clases de egresos'],
      columns: (row) => ({
        name: row.name,
        description: row.description ?? null,
        color: row.color ?? null,
        account: row.account_code
          ? [row.account_code, row.account_name].filter(Boolean).join(' · ')
          : null,
      }),
    },
    save: {
      tool: 'save_expense_categories',
      description: `Crea categorías de gasto o les cambia nombre, descripción y color. Úsala para «crea la categoría Fletes» o «renombra Varios a Imprevistos». No la uses para registrar un gasto (create_expense) ni para su cuenta contable, que se cambia en Gastos. Requiere el id de list_expense_categories para cambiar una; las comparten todas las tiendas de la organización. ${SAVE_RULES}`,
      createPermission: 'store:expenses:create',
      updatePermission: 'store:expenses:update',
      synonyms: ['crear categoría de gasto', 'renombrar tipo de gasto', 'editar categorías de egresos'],
      fields: [nameField(100), description(255), color()],
      dto: { create: CreateExpenseCategoryDto, update: UpdateExpenseCategoryDto },
      unique: [{ key: 'name', label: 'el nombre' }],
      note: 'Estas categorías se comparten con las demás tiendas de la organización.',
      checkWith: 'list_expense_categories',
      create: (dto) => expensesService.createCategory(dto),
      update: (id, dto) => expensesService.updateCategory(id, dto),
    },
  });
}

export function createCashRegisterListTools(
  deps: { cashRegistersService: CashRegistersService } & StoreListDeps,
): RegisteredTool[] {
  const { cashRegistersService, lookups } = deps;
  const isOpen = (row: any) => (row.sessions?.length ?? 0) > 0;
  /** «Desactivar» tiene en la pantalla su propio permiso. */
  const retire = {
    permission: 'store:cash_registers:delete',
    run: async (id: number) => {
      if (isOpen(await cashRegistersService.findOne(id)))
        throw new ConflictException('Tiene un turno abierto');
      return cashRegistersService.remove(id);
    },
  };
  return buildStoreListTools({
    domain: 'cash-register',
    one: 'caja',
    many: 'cajas',
    feminine: true,
    load: () => cashRegistersService.findAll({ include_inactive: true }),
    name: (row) => `${row.name} (${row.code})`,
    read: {
      tool: 'list_cash_registers',
      description:
        'Lista las cajas registradoras con su código, bodega, base sugerida y si están abiertas ahora. Úsala para «¿cuáles cajas tengo?» o para saber el cash_register_id antes de abrir turno. No la uses para los turnos y cuadres pasados (list_cash_sessions) ni para tu turno abierto (get_cash_session_status). No tiene requisitos. Devuelve cada caja y quién la tiene abierta.',
      permissions: ['store:cash_registers:read'],
      synonyms: ['cajas registradoras', 'puntos de caja', 'qué cajas hay'],
      isActive: (row) => row.is_active !== false,
      columns: (row) => ({
        name: row.name,
        code: row.code,
        description: row.description ?? null,
        is_active: row.is_active,
        default_opening_amount: amount(row.default_opening_amount),
        location: row.location?.name ?? null,
        location_id: row.location_id ?? null,
        open_by: isOpen(row)
          ? [
              row.sessions[0].opened_by_user?.first_name,
              row.sessions[0].opened_by_user?.last_name,
            ]
              .filter(Boolean)
              .join(' ') || 'abierta'
          : null,
      }),
    },
    save: {
      tool: 'save_cash_registers',
      description: `Crea cajas registradoras o cambia su nombre, código, bodega, base sugerida y si están activas. Úsala para «crea la caja 2» o «desactiva la caja del segundo piso». No la uses para abrir o cerrar turno (open_cash_session, close_cash_session) ni para mover efectivo. Requiere nombre y código al crear; una caja con turno abierto no se desactiva. ${SAVE_RULES}`,
      createPermission: 'store:cash_registers:create',
      updatePermission: 'store:cash_registers:update',
      synonyms: ['crear caja', 'nueva caja registradora', 'desactivar caja', 'renombrar caja'],
      fields: [
        nameField(100),
        text('code', 'Código', 50, { required: true }),
        description(255),
        money('default_opening_amount', 'Base sugerida', { nullable: true }),
        location('location_id', 'Bodega', lookups, { nullable: true }),
        active(),
      ],
      dto: { create: CreateCashRegisterDto, update: UpdateCashRegisterDto },
      unique: [{ key: 'code', label: 'el código' }],
      checkWith: 'list_cash_registers',
      check: ({ values, current }) =>
        values.is_active === false && current && isOpen(current)
          ? 'tiene un turno abierto: ciérralo antes de desactivarla'
          : null,
      create: (dto) => cashRegistersService.create(dto),
      update: (id, dto) => cashRegistersService.update(id, dto),
      retire,
      undoCreated: retire,
    },
  });
}

export function createMembershipPlanListTools(
  deps: { membershipPlansService: MembershipPlansService } & StoreListDeps,
): RegisteredTool[] {
  const { membershipPlansService, lookups, moduleGate } = deps;
  const CHARGE_FIELDS = ['price', 'product_id', 'tax_category_id', 'tax_is_inclusive'];
  const NO_TAX = 'se cobra este valor, sin sumar impuesto';
  /** Aviso de cada línea: `check` lo calcula (consulta el impuesto) y `warn` lo dice. */
  const notices = new WeakMap<ListValues, string>();

  /** Revisa el impuesto pedido y arma «precio + impuesto = total». */
  const reviewTax = async (
    { values, before, current }: Omit<PlannedLine, 'dto'>,
    { input }: CheckContext,
  ) => {
    const { tax_category_id: asked } = values;
    if (asked && asked !== current?.tax_category_id) {
      try {
        await membershipPlansService.assertTaxAssignable(asked);
      } catch (error) {
        return toolErrorMessage(error).replace(/\.$/, '');
      }
      // Sin modo pedido manda la regla de la tienda, y la tarjeta la muestra.
      if (values.tax_is_inclusive === undefined && input.tax_is_inclusive == null) {
        const mode = await membershipPlansService.defaultInclusive(asked);
        if (mode !== current?.tax_is_inclusive) {
          values.tax_is_inclusive = mode;
          if (current) before.tax_is_inclusive = current.tax_is_inclusive ?? false;
        }
      }
    }
    const plan: ListValues = { ...current, ...values };
    if (!plan.tax_category_id)
      return values.tax_is_inclusive === undefined ? null : 'falta decir qué impuesto lleva';
    const charge = toPlanTaxBreakdown(await membershipPlansService.chargeFor(plan));
    if (!charge) return null;
    const others = plan.product_id
      ? (await membershipPlansService.productTaxes(plan.product_id)).filter(
          ({ id }) => id !== plan.tax_category_id,
        )
      : [];
    notices.set(
      values,
      [
        `se cobra ${planChargeText(charge)}`,
        others.length &&
          `el servicio lleva ${others.map(({ name }) => name).join(', ')}, pero manda el impuesto del plan`,
      ]
        .filter(Boolean)
        .join('; '),
    );
    return null;
  };

  return buildStoreListTools({
    domain: 'memberships',
    one: 'plan de membresía',
    many: 'planes de membresía',
    gate: () => moduleGate.blockFor('memberships_plans'),
    load: () =>
      allPages(async (page, limit) => {
        const { data, meta } = await membershipPlansService.findAll({ page, limit });
        return { rows: data, total: meta.total };
      }),
    name: (row) => row.name,
    save: {
      tool: 'save_membership_plans',
      description: `Crea planes de membresía o cambia su precio, impuesto, duración, cupos y si se siguen vendiendo. Úsala para «crea el plan mensual en 90.000», «ponle IVA al plan mensual» o «sube el plan trimestral». No la uses para inscribir a un cliente (sell_membership). Requiere código y nombre al crear, y el id de list_membership_plans para cambiar uno; las membresías ya vendidas no cambian de precio hasta renovarse. ${SAVE_RULES}`,
      createPermission: 'store:membership_plans:create',
      updatePermission: 'store:membership_plans:update',
      synonyms: ['crear plan de membresía', 'cambiar precio de la mensualidad', 'editar plan del gimnasio'],
      fields: [
        nameField(160),
        text('code', 'Código', 60, { required: true }),
        description(2000),
        money('price', 'Precio', { required: true }),
        {
          key: 'tax_category_id',
          label: 'Impuesto',
          schema: {
            type: 'number',
            description:
              'Impuesto opcional del plan (id de list_tax_categories); null lo quita',
          },
          nullable: true,
          lookup: {
            load: (ids) => membershipPlansService.taxNames(ids),
            missing: 'ese impuesto no existe en esta tienda',
          },
        },
        flag('tax_is_inclusive', 'El precio ya incluye el impuesto'),
        integer('duration_days', 'Duración en días', 1, 3650),
        integer('access_limit_per_period', 'Ingresos por periodo', 0, 100_000, {
          nullable: true,
        }),
        integer('class_limit_per_period', 'Clases por periodo', 0, 100_000, {
          nullable: true,
        }),
        {
          key: 'product_id',
          label: 'Servicio con el que se cobra',
          schema: {
            type: 'number',
            description: 'Servicio con el que se cobra (id de find_products)',
          },
          nullable: true,
          lookup: {
            load: (ids) => lookups.products(ids),
            missing: 'ese producto no existe en esta tienda',
          },
        },
        active(),
        integer('sort_order', 'Orden', 0, 100_000),
      ],
      dto: { create: CreateMembershipPlanDto, update: UpdateMembershipPlanDto },
      unique: [{ key: 'code', label: 'el código' }],
      check: reviewTax,
      // Un impuesto nuevo viaja siempre con su modo: el servicio no lo supone.
      toUpdate: (values, current) =>
        values.tax_category_id && values.tax_is_inclusive === undefined
          ? { ...values, tax_is_inclusive: current.tax_is_inclusive ?? false }
          : values,
      // El modo decide el total: Deshacer devuelve el del plan, no el de la tienda.
      undoExtra: (row, values) =>
        'tax_category_id' in values
          ? {
              left: {
                tax_is_inclusive: values.tax_is_inclusive ?? row.tax_is_inclusive ?? false,
              },
              back: { tax_is_inclusive: row.tax_is_inclusive ?? false },
            }
          : undefined,
      // Sin impuesto en el plan se cobra el precio tal cual, aunque el servicio tenga IVA.
      warn: ({ current, values }) =>
        !current || CHARGE_FIELDS.some((key) => key in values)
          ? (notices.get(values) ?? NO_TAX)
          : null,
      checkWith: 'list_membership_plans',
      create: (dto) => membershipPlansService.create(dto),
      update: (id, dto) => membershipPlansService.update(id, dto),
      undoCreated: {
        permission: 'store:membership_plans:update',
        run: (id) => membershipPlansService.update(id, { is_active: false }),
      },
    },
  });
}

export function createCategoryListTools(
  deps: { categoriesService: CategoriesService } & StoreListDeps,
): RegisteredTool[] {
  const { categoriesService, lookups } = deps;
  const slugOf = (name: unknown) =>
    slugify(String(name ?? ''), { lower: true, strict: true });
  return buildStoreListTools({
    domain: 'products',
    one: 'categoría',
    many: 'categorías',
    feminine: true,
    load: () =>
      allPages(async (page, limit) => {
        const { data, meta } = await categoriesService.findAll({ page, limit });
        return { rows: data, total: meta.total };
      }),
    name: (row) => row.name,
    save: {
      tool: 'save_categories',
      description: `Crea categorías de productos o les cambia nombre, descripción y si se destacan en la tienda en línea. Úsala para «crea las categorías Bebidas, Postres y Entradas» o «renombra Varios». No la uses para meter productos en una (assign_products_to_category) ni para categorías de gasto (save_expense_categories). Requiere el id de list_categories para cambiar una; renombrar cambia su enlace en la tienda en línea. ${SAVE_RULES}`,
      createPermission: 'store:categories:create',
      updatePermission: 'store:categories:update',
      synonyms: ['crear categoría de productos', 'renombrar categoría', 'nuevas categorías del catálogo'],
      fields: [
        nameField(255),
        description(2000),
        flag('is_featured', 'Destacada en la tienda en línea'),
      ],
      dto: { create: CreateCategoryDto, update: UpdateCategoryDto },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_categories',
      check: ({ values, current }, { rows, planned }) => {
        if (values.name && String(values.name).length < 2)
          return 'el nombre debe tener al menos 2 letras';
        if (current && current.state !== 'active')
          return 'está inactiva: se activa en Productos › Categorías';
        // El enlace sale del nombre: «Té» y «Te» chocan aunque se vean distintos.
        const slug = values.name && slugOf(values.name);
        if (slug === '') return 'el nombre necesita letras o números';
        const clash =
          slug &&
          (rows.some((row) => row.id !== current?.id && row.slug === slug) ||
            planned.some((line) => slugOf(line.values.name) === slug));
        return clash ? 'ya hay una categoría con un nombre casi igual' : null;
      },
      create: async (dto) => categoriesService.create(dto, await lookups.currentUser()),
      update: async (id, dto) =>
        categoriesService.update(id, dto, await lookups.currentUser()),
      undoCreated: {
        permission: 'store:categories:delete',
        run: async (id) => {
          await categoriesService.remove(id, await lookups.currentUser());
        },
      },
    },
  });
}

export function createBrandListTools(
  deps: { brandsService: BrandsService } & StoreListDeps,
): RegisteredTool[] {
  const { brandsService, lookups } = deps;
  return buildStoreListTools({
    domain: 'products',
    one: 'marca',
    many: 'marcas',
    feminine: true,
    load: () =>
      allPages(async (page, limit) => {
        const { data, meta } = await brandsService.findAll({ page, limit });
        return { rows: data, total: meta.total };
      }),
    name: (row) => row.name,
    save: {
      tool: 'save_brands',
      description: `Crea marcas o cambia su nombre, descripción, si están activas y si se destacan. Úsala para «agrega las marcas Postobón y Colanta» o «desactiva la marca X». No la uses para poner la marca a los productos (assign_products_to_brand). Requiere el id de list_brands para cambiar una. ${SAVE_RULES}`,
      createPermission: 'store:brands:create',
      updatePermission: 'store:brands:update',
      synonyms: ['crear marca', 'agregar marcas', 'renombrar marca', 'desactivar marca'],
      fields: [
        nameField(100),
        description(2000),
        choice('state', 'Estado', { active: 'activa', inactive: 'inactiva' }),
        flag('is_featured', 'Destacada en la tienda en línea'),
      ],
      dto: { create: CreateBrandDto, update: UpdateBrandDto },
      unique: [{ key: 'name', label: 'el nombre' }],
      checkWith: 'list_brands',
      check: ({ values }) =>
        values.name && String(values.name).length < 2
          ? 'el nombre debe tener al menos 2 letras'
          : null,
      // Renombrar recalcula el enlace de la marca: al deshacer vuelve el suyo.
      undoExtra: (row, values) =>
        values.name && row.slug
          ? {
              left: { slug: brandsService.generateSlug(values.name) },
              back: { slug: row.slug },
            }
          : undefined,
      create: async (dto) => brandsService.create(dto, await lookups.currentUser()),
      update: async (id, dto) =>
        brandsService.update(id, dto, await lookups.currentUser()),
      undoCreated: {
        permission: 'store:brands:update',
        run: async (id) =>
          brandsService.update(
            id,
            { state: BrandState.INACTIVE },
            await lookups.currentUser(),
          ),
      },
    },
  });
}

export function createQuickReplyTools(deps: {
  quickRepliesService: CrmQuickRepliesService;
}): RegisteredTool[] {
  const { quickRepliesService } = deps;
  return buildStoreListTools({
    domain: 'customers',
    one: 'respuesta rápida',
    many: 'respuestas rápidas',
    feminine: true,
    load: () => quickRepliesService.list(),
    name: (row) => row.title,
    read: {
      tool: 'list_quick_replies',
      description:
        'Lista las respuestas rápidas guardadas para la bandeja de mensajes: título, atajo, texto y grupo. Úsala para «¿qué mensajes predefinidos tenemos?» o «muéstrame la respuesta del horario». No la uses para plantillas de WhatsApp aprobadas por Meta ni para leer conversaciones. No tiene requisitos. Devuelve cada respuesta con su texto completo.',
      permissions: ['store:crm_inbox:read'],
      synonyms: ['respuestas rápidas', 'mensajes predefinidos', 'atajos de chat'],
      isActive: (row) => row.is_active !== false,
      searchIn: (row) =>
        `${row.title} ${row.shortcut} ${row.category ?? ''} ${row.body}`,
      columns: (row) => ({
        title: row.title,
        shortcut: row.shortcut,
        body: row.body,
        category: row.category ?? null,
        is_active: row.is_active,
      }),
    },
    save: {
      tool: 'save_quick_replies',
      description: `Crea o cambia respuestas rápidas de la bandeja de mensajes: título, atajo, texto, grupo y si siguen en uso. Úsala para «guarda una respuesta con el horario» o «corrige el mensaje de bienvenida». No la uses para enviar mensajes a un cliente ni para plantillas de WhatsApp. Requiere título, atajo y texto al crear; el texto admite {{cliente}}, {{tienda}} y {{ultimo_pedido}}. ${SAVE_RULES}`,
      createPermission: 'store:crm_inbox:manage',
      updatePermission: 'store:crm_inbox:manage',
      synonyms: ['crear respuesta rápida', 'editar mensaje predefinido', 'nuevo atajo de chat'],
      fields: [
        text('title', 'Título', 80, { required: true }),
        text('shortcut', 'Atajo', 40, {
          required: true,
          clean: (value) => normalizeShortcut(String(value)),
          pattern: {
            test: /^[a-z0-9_-]{1,40}$/,
            reason: 'el atajo solo admite letras, números, guion y guion bajo',
          },
        }),
        text('body', 'Texto', 4096, { required: true }),
        text('category', 'Grupo', 60, { nullable: true }),
        active(),
      ],
      dto: { create: CreateCrmQuickReplyDto, update: UpdateCrmQuickReplyDto },
      unique: [{ key: 'shortcut', label: 'el atajo' }],
      checkWith: 'list_quick_replies',
      create: (dto) => quickRepliesService.create(dto),
      update: (id, dto) => quickRepliesService.update(id, dto),
      undoCreated: {
        permission: 'store:crm_inbox:manage',
        run: (id) => quickRepliesService.update(id, { is_active: false }),
      },
    },
  });
}

const FIELD_ENTITIES = {
  customer: 'clientes',
  booking: 'reservas',
  order: 'órdenes',
  service_session: 'atenciones',
};
const FIELD_TYPES = {
  text: 'texto corto',
  textarea: 'texto largo',
  number: 'número',
  date: 'fecha',
  select: 'lista de opciones',
  checkbox: 'sí o no',
  file: 'archivo',
  email: 'correo',
  phone: 'teléfono',
  url: 'enlace',
};

export function createCustomFieldTools(deps: {
  metadataFieldsService: MetadataFieldsService;
}): RegisteredTool[] {
  const { metadataFieldsService } = deps;
  const keyOf = (label: unknown) =>
    slugify(String(label ?? ''), {
      lower: true,
      strict: true,
      replacement: '_',
    }).slice(0, 100);
  return buildStoreListTools({
    domain: 'settings-admin',
    one: 'campo personalizado',
    many: 'campos personalizados',
    load: () => metadataFieldsService.listFields(undefined, true),
    name: (row) => row.label,
    read: {
      tool: 'list_custom_fields',
      description:
        'Lista los campos personalizados que la tienda agregó a clientes, reservas, órdenes o atenciones, con su tipo y si son obligatorios. Úsala para «¿qué datos extra le pedimos al cliente?». No la uses para ver los valores que llenó un cliente (get_customer_crm_profile) ni para ajustes generales (get_store_settings). No tiene requisitos. Devuelve cada campo, dónde aparece y sus opciones.',
      permissions: ['store:settings:read'],
      synonyms: ['campos personalizados', 'datos adicionales del cliente', 'campos extra'],
      isActive: (row) => row.is_active !== false,
      searchIn: (row) => `${row.label} ${row.field_key}`,
      columns: (row) => ({
        label: row.label,
        entity_type: row.entity_type,
        field_key: row.field_key,
        field_type: row.field_type,
        is_required: row.is_required,
        options: row.options ?? null,
        description: row.description ?? null,
        display_mode: row.display_mode,
        sort_order: row.sort_order,
        is_active: row.is_active,
      }),
    },
    save: {
      tool: 'save_custom_fields',
      description: `Crea campos personalizados para clientes, reservas, órdenes o atenciones, o cambia su etiqueta, opciones, orden, obligatoriedad y si siguen activos. Úsala para «agrega el dato alergias a los clientes». No la uses para llenar el dato de un cliente puntual ni para armar formularios de ingreso. Requiere etiqueta, dónde va y tipo al crear; dónde va y el tipo no se cambian después. ${SAVE_RULES}`,
      createPermission: 'store:settings:write',
      updatePermission: 'store:settings:write',
      synonyms: ['crear campo personalizado', 'agregar dato al cliente', 'pedir un dato nuevo'],
      fields: [
        text('label', 'Etiqueta', 255, { required: true }),
        choice('entity_type', 'Dónde va', FIELD_ENTITIES, {
          required: true,
          createOnly: true,
        }),
        choice('field_type', 'Tipo', FIELD_TYPES, {
          required: true,
          createOnly: true,
        }),
        {
          key: 'options',
          label: 'Opciones',
          schema: {
            type: 'array',
            items: { type: 'string' },
            description: 'Opciones del tipo select, la lista completa',
          },
          text: (value) => (value as string[]).join(', '),
        },
        description(500),
        flag('is_required', 'Obligatorio'),
        choice('display_mode', 'Se muestra en', {
          summary: 'resumen',
          detail: 'detalle',
        }),
        integer('sort_order', 'Orden', 0, 100_000),
        active({ editOnly: true }),
      ],
      dto: { create: CreateMetadataFieldDto, update: UpdateMetadataFieldDto },
      checkWith: 'list_custom_fields',
      check: ({ values, current }, { rows, planned }) => {
        const type = values.field_type ?? current?.field_type;
        if (values.options && type !== 'select')
          return 'las opciones solo aplican al tipo lista de opciones';
        if (
          type === 'select' &&
          (!current || values.options) &&
          !values.options?.length
        )
          return 'falta decir sus opciones';
        if (current) return null;
        const key = keyOf(values.label);
        if (!key) return 'la etiqueta necesita letras o números';
        const taken =
          rows.some(
            (row) =>
              row.entity_type === values.entity_type && row.field_key === key,
          ) ||
          planned.some(
            (line) =>
              line.values.entity_type === values.entity_type &&
              keyOf(line.values.label) === key,
          );
        return taken ? 'ya hay un campo con ese nombre ahí' : null;
      },
      // Activar o no va por su propia ruta en la pantalla.
      toCreate: (values) => ({ ...values, field_key: keyOf(values.label) }),
      toUpdate: ({ is_active: _ignored, ...values }) => values,
      create: (dto) => metadataFieldsService.createField(dto),
      update: async (id, dto, _context, { is_active, ...rest }) => {
        if (Object.keys(rest).length)
          await metadataFieldsService.updateField(id, dto);
        if (is_active !== undefined)
          await metadataFieldsService.toggleField(id, is_active);
      },
      undoCreated: {
        permission: 'store:settings:write',
        run: (id) => metadataFieldsService.toggleField(id, false),
      },
    },
  });
}
