import { Injectable, ConflictException } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { CreateAccountDto } from './dto/create-account.dto';
import { UpdateAccountDto } from './dto/update-account.dto';
import { QueryAccountDto } from './dto/query-account.dto';
import { EntryLinesDelegate, withMovementFlags } from './movement-flags.util';
import { Prisma } from '@prisma/client';
import { codePrefixesWhere } from './code-prefixes.util';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';

@Injectable()
export class ChartOfAccountsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScopeService: FiscalScopeService,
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
        nature: create_dto.nature as any,
        parent_id: create_dto.parent_id || null,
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

    const updated = await this.prisma.chart_of_accounts.update({
      where: { id },
      data: {
        ...update_dto,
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

    return updated;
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
