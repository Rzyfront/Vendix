import { Injectable, ConflictException, BadRequestException } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  AccountNatureEnum,
  CreateAccountDto,
  natureForAccount,
} from './dto/create-account.dto';
import {
  AccountMappingService,
  mappingConceptLabel,
} from '../account-mappings/account-mapping.service';
import { UpdateAccountDto } from './dto/update-account.dto';
import { QueryAccountDto } from './dto/query-account.dto';
import { EntryLinesDelegate, withMovementFlags } from './movement-flags.util';
import { Prisma } from '@prisma/client';
import { codePrefixesWhere } from './code-prefixes.util';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { ImportAccountsDto } from './dto/import-accounts.dto';
import { planAccountImport, type ImportAccountRow } from './account-import.util';

/** One row of {@link ChartOfAccountsService.importAccountsForEntity}. */
export interface ImportAccountForEntityRow extends ImportAccountRow {
  /** Explicit nature; wins over the one `planAccountImport` derives. */
  nature?: AccountNatureEnum | 'debit' | 'credit';
}

export interface ImportAccountsForEntityResult {
  created: number;
  skipped: number;
  /** Created accounts, parents before children. */
  created_accounts: Array<{ id: number; code: string }>;
  /** Codes the plan already had (left untouched). */
  skipped_codes: string[];
}

/** Mapping states in which the engine does not post to the configured account. */
const BLOCKING_MAPPING_STATUSES: ReadonlySet<string> = new Set([
  'meaning_mismatch',
  'missing',
  'inactive',
  'not_postable',
]);

@Injectable()
export class ChartOfAccountsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScopeService: FiscalScopeService,
    private readonly accountMappings: AccountMappingService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  /**
   * Builds the tenant-scoped `where` shared by {@link findAll} and
   * {@link findAllPaginated} so both read exactly the same rows.
   */
  private buildWhere(
    accountingEntityId: number,
    query: QueryAccountDto,
  ): Prisma.chart_of_accountsWhereInput {
    const {
      search,
      ids,
      account_type,
      parent_id,
      level,
      accepts_entries,
      is_active,
      code_prefixes,
    } = query;
    // Prefixes never narrow the hydration path: a stored value must render
    // even if it falls outside the allowed classes.
    const prefixes = ids?.length ? null : codePrefixesWhere(code_prefixes);

    return {
      accounting_entity_id: accountingEntityId,
      ...(prefixes && { AND: [prefixes] }),
      // `ids` is the hydration path for server-search selectors: when present
      // it pins the result set, so `search` is intentionally ignored (a
      // selector never sends both).
      ...(ids?.length
        ? { id: { in: ids } }
        : search
          ? {
              OR: [
                { code: { contains: search, mode: 'insensitive' as const } },
                { name: { contains: search, mode: 'insensitive' as const } },
              ],
            }
          : {}),
      ...(account_type && { account_type: account_type as any }),
      ...(parent_id !== undefined && { parent_id }),
      ...(level !== undefined && { level }),
      ...(accepts_entries !== undefined && { accepts_entries }),
      ...(is_active !== undefined && { is_active }),
    };
  }

  private async resolveEntity() {
    const context = this.getContext();
    return this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });
  }

  /**
   * Flat list of accounts.
   *
   * Kept array-returning on purpose, but no longer for the reason it used to
   * be: `OrgChartOfAccountsService` delegated here and now delegates to
   * {@link findAllPaginated}, so both HTTP lanes answer the same paginated
   * envelope. Its remaining consumer is the AI tool at
   * `ai-engine/tools/domains/accounting.tools.ts:894`, which wants the plain
   * array and has no page footer to fill.
   */
  async findAll(query: QueryAccountDto) {
    const accountingEntity = await this.resolveEntity();

    if (query.tree) {
      return this.getTree();
    }

    const where = this.buildWhere(accountingEntity.id, query);

    const accounts = await this.prisma.chart_of_accounts.findMany({
      where,
      orderBy: { code: 'asc' },
      take: query.limit ?? 100,
      skip: query.offset ?? 0,
      include: {
        parent: {
          select: { id: true, code: true, name: true },
        },
        children: {
          select: {
            id: true,
            code: true,
            name: true,
            account_type: true,
            level: true,
          },
          orderBy: { code: 'asc' },
        },
      },
    });

    return accounts;
  }

  /**
   * Same rows as {@link findAll}, plus the total the client needs to know
   * whether there is more to search for.
   *
   * Envelope shape mirrors the sibling `JournalEntriesService.findAll`
   * (`{ data, meta: { total, page, limit, total_pages } }`) so the controller
   * can hand it to `ResponseService.paginated()` — the repo-wide contract.
   */
  async findAllPaginated(query: QueryAccountDto) {
    const accountingEntity = await this.resolveEntity();
    const where = this.buildWhere(accountingEntity.id, query);

    const limit = query.limit ?? 100;
    // `offset` is the selector-facing cursor; `page` stays supported for the
    // table-style consumers. Whichever arrives, both are reported back.
    const skip = query.offset ?? (query.page ? (query.page - 1) * limit : 0);
    const page = query.page ?? Math.floor(skip / limit) + 1;

    const [data, total] = await Promise.all([
      this.prisma.chart_of_accounts.findMany({
        where,
        orderBy: { code: 'asc' },
        take: limit,
        skip,
        include: {
          parent: {
            select: { id: true, code: true, name: true },
          },
          children: {
            select: {
              id: true,
              code: true,
              name: true,
              account_type: true,
              level: true,
            },
            orderBy: { code: 'asc' },
          },
        },
      }),
      this.prisma.chart_of_accounts.count({ where }),
    ]);

    return {
      data: query.with_movements
        ? await withMovementFlags(
            this.prisma.accounting_entry_lines as unknown as EntryLinesDelegate,
            data,
          )
        : data,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async getTree() {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });

    const all_accounts = await this.prisma.chart_of_accounts.findMany({
      where: { accounting_entity_id: accountingEntity.id },
      orderBy: { code: 'asc' },
      include: {
        children: {
          select: {
            id: true,
            code: true,
            name: true,
            account_type: true,
            nature: true,
            level: true,
            is_active: true,
            accepts_entries: true,
          },
          orderBy: { code: 'asc' },
        },
      },
    });

    // Return only root-level accounts (parent_id is null), children are included via relation
    const root_accounts = all_accounts.filter(
      (account) => account.parent_id === null,
    );
    return root_accounts;
  }

  async findOne(id: number) {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });

    const account = await this.prisma.chart_of_accounts.findFirst({
      where: { id, accounting_entity_id: accountingEntity.id },
      include: {
        parent: {
          select: { id: true, code: true, name: true },
        },
        children: {
          select: {
            id: true,
            code: true,
            name: true,
            account_type: true,
            nature: true,
            level: true,
            is_active: true,
            accepts_entries: true,
          },
          orderBy: { code: 'asc' },
        },
      },
    });

    if (!account) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_001);
    }

    return account;
  }

  async create(create_dto: CreateAccountDto) {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });
    let level = 1;
    let parent_id: number | null = create_dto.parent_id || null;
    // r2 H1: the parent's nature feeds the derived nature of a subaccount.
    let parent_nature: { account_type: string; nature: string } | null = null;

    // Validate parent exists and set level
    if (create_dto.parent_id) {
      const parent = await this.prisma.chart_of_accounts.findFirst({
        where: { id: create_dto.parent_id, accounting_entity_id: accountingEntity.id },
      });

      if (!parent) {
        throw new VendixHttpException(
          ErrorCodes.ACC_FIND_001,
          'La cuenta padre no existe en el plan de cuentas.',
        );
      }

      level = parent.level + 1;
      parent_nature = parent;
    } else if (create_dto.parent_code?.trim()) {
      // S13 — CSV import: parent by code, validated as a real hierarchy.
      const parent_code = create_dto.parent_code.trim();
      if (!create_dto.code.startsWith(parent_code) || create_dto.code === parent_code) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `La cuenta ${create_dto.code} no puede estar bajo ${parent_code}: el código de una subcuenta empieza por el de su cuenta padre.`,
        );
      }
      const parent = await this.prisma.chart_of_accounts.findFirst({
        where: { code: parent_code, accounting_entity_id: accountingEntity.id },
      });
      if (!parent) {
        throw new VendixHttpException(
          ErrorCodes.ACC_FIND_001,
          `La cuenta padre ${parent_code} no existe en el plan de cuentas: impórtala antes que ${create_dto.code}.`,
        );
      }
      if (parent.accepts_entries) {
        throw new VendixHttpException(
          ErrorCodes.ACC_VALIDATE_001,
          `La cuenta padre ${parent_code} (${parent.name}) recibe movimientos: una cuenta auxiliar no puede tener subcuentas.`,
        );
      }
      parent_id = parent.id;
      level = parent.level + 1;
      parent_nature = parent;
    }

    // Validate code uniqueness within organization (handled by @@unique but give better error)
    const existing = await this.prisma.chart_of_accounts.findFirst({
      where: {
        code: create_dto.code,
        accounting_entity_id: accountingEntity.id,
      },
    });

    if (existing) {
      throw new ConflictException(
        `Ya existe una cuenta con el código ${create_dto.code} en este plan de cuentas.`,
      );
    }

    const account = await this.prisma.chart_of_accounts.create({
      data: {
        code: create_dto.code,
        name: create_dto.name,
        account_type: create_dto.account_type as any,
        nature: (create_dto.nature ??
          natureForAccount({
            name: create_dto.name,
            account_type: create_dto.account_type,
            parent: parent_nature,
          })) as any,
        parent_id,
        level,
        is_active: create_dto.is_active ?? true,
        accepts_entries: create_dto.accepts_entries ?? false,
        organization_id: context.organization_id!,
        accounting_entity_id: accountingEntity.id,
      },
      include: {
        parent: {
          select: { id: true, code: true, name: true },
        },
      },
    });

    return account;
  }

  /**
   * r3 H2 — imports a whole custom plan at once. It has no HTTP endpoint of
   * its own: the Importador (u3-09) consumes it (CONTRATO-CONTABLE §4b).
   * Every row is validated first (`planAccountImport`): with any error nothing
   * is written and the response lists each row with its reason. Otherwise all
   * accounts are created in ONE transaction, parents before children, so the
   * plan is never left half imported; codes the plan already has are skipped,
   * so retrying the same file is idempotent.
   */
  async importAccounts(dto: ImportAccountsDto) {
    const context = this.getContext();
    const accountingEntity = await this.resolveEntity();
    const result = await this.importAccountsForEntity(
      accountingEntity.id,
      dto.accounts,
      { organization_id: context.organization_id! },
    );
    return { created: result.created, skipped: result.skipped };
  }

  /**
   * u3-09 — {@link importAccounts} for one accounting entity, callable from
   * the importer's worker (no request context) and inside its transaction
   * (CONTRATO-CONTABLE §4b, approved by Perla). Same plan, same validation,
   * same all-or-nothing write:
   * - `tx`: every read and write runs in the caller's transaction and no
   *   other one is opened (Prisma does not nest); without it, one transaction
   *   of its own, as `importAccounts`.
   * - `organization_id`: the caller already knows it (the request context in
   *   `importAccounts`); otherwise it is read from the entity.
   * - A row may carry an explicit `nature`: it wins over the derived one (the
   *   importer resolves type and nature by its own precedence, §6.2).
   * Returns the id of each created account so the importer can record it.
   *
   * Tenancy: with `tx` (the worker path) the entity is always read, and
   * when `organization_id` is given it must belong to it (otherwise
   * `ACC_FIND_001`, nothing written). Without `tx` the entity comes already
   * resolved for the request tenant (`importAccounts`) and is not re-read.
   */
  async importAccountsForEntity(
    accounting_entity_id: number,
    accounts: readonly ImportAccountForEntityRow[],
    options: { tx?: Prisma.TransactionClient; organization_id?: number } = {},
  ): Promise<ImportAccountsForEntityResult> {
    const { tx } = options;
    const read = tx ?? (options.organization_id === undefined ? this.prisma.withoutScope() : this.prisma);
    let organization_id = options.organization_id;
    if (organization_id === undefined || tx) {
      const entity = await (tx ?? this.prisma.withoutScope()).accounting_entities.findFirst({
        where: {
          id: accounting_entity_id,
          ...(organization_id === undefined ? {} : { organization_id }),
        },
        select: { organization_id: true },
      });
      if (!entity) {
        throw new VendixHttpException(
          ErrorCodes.ACC_FIND_001,
          `La entidad contable ${accounting_entity_id} no existe.`,
        );
      }
      organization_id = entity.organization_id;
    }

    const existing = await read.chart_of_accounts.findMany({
      where: { accounting_entity_id },
      select: {
        id: true,
        code: true,
        name: true,
        level: true,
        accepts_entries: true,
        account_type: true,
        nature: true,
      },
    });
    const plan = planAccountImport(accounts, existing);
    if (plan.errors.length > 0) {
      const n = plan.errors.length;
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        n === 1
          ? 'Una fila del archivo tiene un error: no se importó ninguna cuenta.'
          : `${n} filas del archivo tienen errores: no se importó ninguna cuenta.`,
        { row_errors: plan.errors.slice(0, 200), error_count: n },
      );
    }

    // An explicit nature of the row wins over the derived one (u3-09).
    const explicit_nature = new Map<string, AccountNatureEnum>();
    for (const row of accounts) {
      if (row.nature) explicit_nature.set(String(row.code ?? '').trim(), row.nature as AccountNatureEnum);
    }
    const ids = new Map<string, number>(existing.map((a) => [a.code, a.id]));
    const created_accounts: Array<{ id: number; code: string }> = [];
    const write = async (client: Prisma.TransactionClient) => {
      for (const account of plan.creates) {
        const created = await client.chart_of_accounts.create({
          data: {
            code: account.code,
            name: account.name,
            account_type: account.account_type as any,
            nature: (explicit_nature.get(account.code) ?? account.nature) as any,
            parent_id: account.parent_code
              ? (ids.get(account.parent_code) ?? null)
              : null,
            level: account.level,
            is_active: true,
            accepts_entries: account.accepts_entries,
            organization_id: organization_id!,
            accounting_entity_id,
          },
          select: { id: true },
        });
        ids.set(account.code, created.id);
        created_accounts.push({ id: created.id, code: account.code });
      }
    };
    if (tx) {
      await write(tx);
    } else {
      // `importAccounts`: the store-scoped client, as before; the worker
      // without `tx`: the unscoped one (no request context).
      const owner = read as unknown as {
        $transaction(
          fn: (inner: Prisma.TransactionClient) => Promise<void>,
          options: { timeout: number },
        ): Promise<void>;
      };
      await owner.$transaction(write, { timeout: 120_000 });
    }

    return {
      created: plan.creates.length,
      skipped: plan.skipped.length,
      created_accounts,
      skipped_codes: plan.skipped,
    };
  }

  async update(id: number, update_dto: UpdateAccountDto) {
    const account = await this.findOne(id);

    // If changing parent, recalculate level
    let level = account.level;
    if (
      update_dto.parent_id !== undefined &&
      update_dto.parent_id !== account.parent_id
    ) {
      if (update_dto.parent_id === null) {
        level = 1;
      } else {
        // Prevent circular reference
        if (update_dto.parent_id === id) {
          throw new ConflictException(
            'Una cuenta no puede ser su propia cuenta padre.',
          );
        }

        const parent = await this.prisma.chart_of_accounts.findFirst({
          where: {
            id: update_dto.parent_id,
            accounting_entity_id: account.accounting_entity_id,
          },
        });

        if (!parent) {
          throw new VendixHttpException(
            ErrorCodes.ACC_FIND_001,
            'La cuenta padre no existe en el plan de cuentas.',
          );
        }

        level = parent.level + 1;
      }
    }

    // If changing code, validate uniqueness
    if (update_dto.code && update_dto.code !== account.code) {
      // QUI-1112 (FQ7): the code is what reports, exógena and the books show
      // for every posted line; renaming it once it has movements would rewrite
      // history silently. The name can still change, and the account can be
      // deactivated and replaced by a new one.
      const entry_lines_count = await this.prisma.accounting_entry_lines.count({
        where: { account_id: id },
      });
      if (entry_lines_count > 0) {
        throw new VendixHttpException(
          ErrorCodes.ACC_ACCOUNT_CODE_LOCKED,
          `La cuenta ${account.code} ya tiene movimientos contables: su código no se puede cambiar. Puedes cambiar su nombre, o desactivarla y crear una cuenta nueva con el código que necesitas.`,
        );
      }

      const existing = await this.prisma.chart_of_accounts.findFirst({
        where: {
          code: update_dto.code,
          accounting_entity_id: account.accounting_entity_id,
          id: { not: id },
        },
      });

      if (existing) {
        throw new ConflictException(
          `Ya existe una cuenta con el código ${update_dto.code} en este plan de cuentas.`,
        );
      }
    }

    // parent_code is only an import convenience of create().
    const { parent_code: _parent_code, ...update_data } = update_dto;

    const updated = await this.prisma.chart_of_accounts.update({
      where: { id },
      data: {
        ...update_data,
        ...(update_dto.account_type && {
          account_type: update_dto.account_type as any,
        }),
        ...(update_dto.nature && { nature: update_dto.nature as any }),
        level,
      },
      include: {
        parent: {
          select: { id: true, code: true, name: true },
        },
        children: {
          select: { id: true, code: true, name: true },
          orderBy: { code: 'asc' },
        },
      },
    });

    // S13: a change of meaning (name, type or nature) of an account that a
    // concept posts to is saved, but the person is told which concepts use it:
    // a system default stops matching and its entries go to the equivalent or
    // to «Partidas por Clasificar».
    const meaning_changed =
      (update_dto.name !== undefined && update_dto.name !== account.name) ||
      (update_dto.account_type !== undefined &&
        update_dto.account_type !== account.account_type) ||
      (update_dto.nature !== undefined && update_dto.nature !== account.nature);
    if (meaning_changed) {
      const mapping_notice = await this.affectedMappingsNotice(account.code, id);
      if (mapping_notice) return { ...updated, mapping_notice };
    }

    return updated;
  }

  /**
   * Concepts that post to this account, read from the single mapping service
   * (`AccountMappingService.getMappings`) in the scope the posting engine
   * reads: rows of the effective store (fiscal STORE) or of the organization
   * (fiscal ORGANIZATION), the system default where no row exists, and the
   * account the engine really uses when it is an equivalent. This notice never
   * filters mapping rows on its own.
   */
  private async affectedMappingsNotice(
    code: string,
    account_id: number,
  ): Promise<string | null> {
    const { organization_id } = this.getContext();
    const keys = new Set<string>();
    let scope_unknown = false;
    try {
      const mappings = await this.accountMappings.getMappings(organization_id!);
      for (const m of mappings) {
        // The account the engine really posts to: the equivalent when there
        // is one; the configured account only when it is usable. Blocking
        // states (meaning mismatch, missing, inactive, not postable) go to
        // the suspense account, so they are not «using» this account.
        const posts_here = m.effective_account_code
          ? m.effective_account_code === code
          : !BLOCKING_MAPPING_STATUSES.has(m.account_status) &&
            (m.account_id === account_id || m.account_code === code);
        if (posts_here) keys.add(m.mapping_key);
      }
    } catch (error) {
      // Fiscal scope STORE with several stores and no store in the request:
      // which concepts post here depends on each store's mappings.
      if (!(error instanceof BadRequestException)) throw error;
      scope_unknown = true;
    }
    const entities = await this.entitiesUsingAccount(code);
    if (keys.size === 0 && entities.length === 0 && !scope_unknown) return null;

    const parts: string[] = [];
    if (scope_unknown) {
      parts.push(
        `No se pudo saber qué conceptos de Mapeos usan la cuenta ${code}: con contabilidad por tienda depende de cada tienda. ` +
          `Si cambió su significado, revisa Contabilidad → Configuración → Mapeos en cada tienda.`,
      );
    }
    if (keys.size > 0) {
      const labels = [...keys].sort().map((k) => `«${mappingConceptLabel(k)}»`);
      const shown = labels.slice(0, 5).join(', ');
      const more = labels.length > 5 ? ` y ${labels.length - 5} más` : '';
      parts.push(
        `La cuenta ${code} la usan ${keys.size === 1 ? 'este concepto' : 'estos conceptos'}: ${shown}${more}. ` +
          `Si cambió su significado, revisa Contabilidad → Configuración → Mapeos: ` +
          `una cuenta del sistema que ya no corresponde se reemplaza por su equivalente ` +
          `si tu plan tiene una; si no, los asientos van a la cuenta transitoria de ` +
          `Partidas por Clasificar (o quedan pendientes si el plan no tiene dónde crearla).`,
      );
    }
    if (entities.length > 0) {
      // r3 H7: an account chosen on an entity is the person's choice: the
      // engine keeps posting there after a rename, so the person must review it.
      parts.push(
        `${keys.size > 0 ? 'También la eligieron' : `La cuenta ${code} la eligieron`}: ${entities.join(', ')}. ` +
          `Esas elecciones siguen contabilizando en ella: si cambió su significado, cámbialas en cada una.`,
      );
    }
    return parts.join(' ');
  }

  /**
   * r3 H7 — entities whose own account (chosen by the person) is `code`:
   * withholding concepts, expense, product and fixed asset categories, and
   * products/variants. Scoped by the store Prisma client like every read here.
   */
  private async entitiesUsingAccount(code: string): Promise<string[]> {
    const names = (rows: Array<{ name: string }>, label: string) =>
      rows.map((r) => `${label} «${r.name}»`);
    const [concepts, expense, product_categories, asset_categories, products, variants] =
      await Promise.all([
        this.prisma.withholding_concepts.findMany({
          where: { account_code: code },
          select: { name: true },
          take: 5,
        }),
        this.prisma.expense_categories.findMany({
          where: { account_code: code },
          select: { name: true },
          take: 5,
        }),
        this.prisma.categories.findMany({
          where: { account_code: code },
          select: { name: true },
          take: 5,
        }),
        this.prisma.fixed_asset_categories.findMany({
          where: {
            OR: [
              { asset_account_code: code },
              { expense_account_code: code },
              { depreciation_account_code: code },
            ],
          },
          select: { name: true },
          take: 5,
        }),
        this.prisma.products.count({ where: { account_code: code } }),
        this.prisma.product_variants.count({ where: { account_code: code } }),
      ]);
    const list = [
      ...names(concepts, 'concepto de retención'),
      ...names(expense, 'categoría de gasto'),
      ...names(product_categories, 'categoría de producto'),
      ...names(asset_categories, 'categoría de activo fijo'),
    ];
    if (products > 0) list.push(products === 1 ? '1 producto' : `${products} productos`);
    if (variants > 0) list.push(variants === 1 ? '1 variante' : `${variants} variantes`);
    return list;
  }

  async remove(id: number) {
    const account = await this.findOne(id);

    // Check if has children
    if (account.children && account.children.length > 0) {
      throw new ConflictException(
        'No se puede eliminar una cuenta que tiene subcuentas. Elimina primero sus subcuentas.',
      );
    }

    // Check if has journal entry lines
    const entry_lines_count = await this.prisma.accounting_entry_lines.count({
      where: { account_id: id },
    });

    if (entry_lines_count > 0) {
      throw new ConflictException(
        'No se puede eliminar una cuenta que ya tiene movimientos contables. Puedes desactivarla.',
      );
    }

    await this.prisma.chart_of_accounts.delete({
      where: { id },
    });
  }

  /**
   * Find account by code within the current organization scope
   */
  async findByCode(code: string) {
    const context = this.getContext();
    const accountingEntity = await this.fiscalScopeService.resolveAccountingEntityForFiscal({
      organization_id: context.organization_id!,
      store_id: context.store_id,
    });

    return this.prisma.chart_of_accounts.findFirst({
      where: { code, accounting_entity_id: accountingEntity.id },
    });
  }
}
