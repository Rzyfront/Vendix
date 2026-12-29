import { Controller, Get, Param, ParseIntPipe, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { CustomerSalesHistoryService } from './customer-sales-history.service';

export class QueryCustomerPurchasesDto {
  @ApiPropertyOptional({ description: '`next_cursor` de la página anterior' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  cursor?: string;

  @ApiPropertyOptional({ default: 10, maximum: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(25)
  limit?: number = 10;
}

/**
 * «Compras anteriores» of the profile of a customer (§18.3, u6-06). Only
 * reads: what the previous system sold is never an order nor an invoice here.
 *
 * The decorator asks for the permission of the archive; the one of customers,
 * which is needed too, is asked for by the service ({@link PermissionsGuard}
 * takes any of the ones it is given). The customer goes by id: their document
 * is never in an address.
 */
@Controller('store/imports/archive/customers/:customer_id/purchases')
@UseGuards(PermissionsGuard)
export class CustomerSalesHistoryController {
  constructor(
    private readonly sales: CustomerSalesHistoryService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Compras de un cliente en el sistema anterior, de la más reciente a la más antigua' })
  @Get()
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async list(@Param('customer_id', ParseIntPipe) customerId: number, @Query() query: QueryCustomerPurchasesDto) {
    const { data, ...meta } = await this.sales.purchases(customerId, query);
    return this.responseService.success(data, 'Compras del sistema anterior', meta);
  }

  @ApiOperation({ summary: 'Una compra del sistema anterior, con sus productos' })
  @Get(':archive_id/:row')
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async detail(
    @Param('customer_id', ParseIntPipe) customerId: number,
    @Param('archive_id', ParseIntPipe) archiveId: number,
    @Param('row', ParseIntPipe) row: number,
  ) {
    return this.responseService.success(await this.sales.purchase(customerId, archiveId, row), 'Compra del sistema anterior');
  }
}
