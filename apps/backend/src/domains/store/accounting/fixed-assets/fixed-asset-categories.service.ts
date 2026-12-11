import { Injectable, ConflictException } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { CreateFixedAssetCategoryDto } from './dto/create-category.dto';
import { UpdateFixedAssetCategoryDto } from './dto/update-category.dto';
import {
  assertEntityAccountCode,
  FIXED_ASSET_COST_ACCOUNT_RULE,
  assertOrganizationWideAccountCode,
  FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE,
  FIXED_ASSET_EXPENSE_ACCOUNT_RULE,
} from '../shared/entity-account-code';

@Injectable()
export class FixedAssetCategoriesService {
  constructor(private readonly prisma: StorePrismaService) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  async findAll() {
    return this.prisma.fixed_asset_categories.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: { fixed_assets: true },
        },
      },
    });
  }

  async findOne(id: number) {
    const category = await this.prisma.fixed_asset_categories.findFirst({
      where: { id },
      include: {
        _count: {
          select: { fixed_assets: true },
        },
      },
    });

    if (!category) {
      throw new VendixHttpException(ErrorCodes.FIXED_ASSET_CATEGORY_NOT_FOUND);
    }

    return category;
  }

  /**
   * C5 — the category's own accounts must be active auxiliaries of the right
   * class (accumulated depreciation 1592/1597, depreciation expense
   * 5160/5165/5260/5265 or indirect costs 73);
   * empty clears them and the depreciation goes to the mapping.
   */
  private async validateAccounts(
    organization_id: number,
    dto: Pick<
      UpdateFixedAssetCategoryDto,
      'depreciation_account_code' | 'expense_account_code' | 'asset_account_code'
    >,
  ) {
    const out: {
      depreciation_account_code?: string | null;
      expense_account_code?: string | null;
      asset_account_code?: string | null;
    } = {};
    if (dto.depreciation_account_code !== undefined) {
      out.depreciation_account_code = await assertEntityAccountCode(
        this.prisma,
        organization_id,
        dto.depreciation_account_code,
        FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE,
      );
      // r3 H8: an organization-wide category posts in every chart.
      await assertOrganizationWideAccountCode(
        this.prisma,
        organization_id,
        out.depreciation_account_code,
        FIXED_ASSET_DEPRECIATION_ACCOUNT_RULE,
      );
    }
    if (dto.expense_account_code !== undefined) {
      out.expense_account_code = await assertEntityAccountCode(
        this.prisma,
        organization_id,
        dto.expense_account_code,
        FIXED_ASSET_EXPENSE_ACCOUNT_RULE,
      );
      // r3 H8: an organization-wide category posts in every chart.
      await assertOrganizationWideAccountCode(
        this.prisma,
        organization_id,
        out.expense_account_code,
        FIXED_ASSET_EXPENSE_ACCOUNT_RULE,
      );
    }
    if (dto.asset_account_code !== undefined) {
      out.asset_account_code = await assertEntityAccountCode(
        this.prisma,
        organization_id,
        dto.asset_account_code,
        FIXED_ASSET_COST_ACCOUNT_RULE,
      );
      // r3 H8: an organization-wide category posts in every chart.
      await assertOrganizationWideAccountCode(
        this.prisma,
        organization_id,
        out.asset_account_code,
        FIXED_ASSET_COST_ACCOUNT_RULE,
      );
    }
    return out;
  }

  async create(dto: CreateFixedAssetCategoryDto) {
    const context = this.getContext();
    const accounts = await this.validateAccounts(context.organization_id!, dto);

    return this.prisma.fixed_asset_categories.create({
      data: {
        organization_id: context.organization_id,
        name: dto.name,
        default_useful_life_months: dto.default_useful_life_months ?? 60,
        default_depreciation_method:
          (dto.default_depreciation_method as any) ?? 'straight_line',
        default_salvage_percentage: dto.default_salvage_percentage ?? 0,
        depreciation_account_code: accounts.depreciation_account_code ?? null,
        expense_account_code: accounts.expense_account_code ?? null,
        asset_account_code: accounts.asset_account_code ?? null,
      },
    });
  }

  async update(id: number, dto: UpdateFixedAssetCategoryDto) {
    const category = await this.findOne(id);
    const accounts = await this.validateAccounts(category.organization_id, dto);

    return this.prisma.fixed_asset_categories.update({
      where: { id },
      data: {
        ...dto,
        ...accounts,
        ...(dto.default_depreciation_method && {
          default_depreciation_method: dto.default_depreciation_method as any,
        }),
        updated_at: new Date(),
      },
    });
  }

  async remove(id: number) {
    const category = await this.findOne(id);

    // Validate no active assets
    const active_assets_count = await this.prisma.fixed_assets.count({
      where: {
        category_id: id,
        status: 'active',
      },
    });

    if (active_assets_count > 0) {
      throw new ConflictException(
        'Cannot delete category with active fixed assets',
      );
    }

    await this.prisma.fixed_asset_categories.delete({
      where: { id },
    });
  }
}
