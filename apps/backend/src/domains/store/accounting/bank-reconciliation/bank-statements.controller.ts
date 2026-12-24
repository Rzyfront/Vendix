import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { BankStatementsService } from './bank-statements.service';

/** QUI-1330 — extractos originales: verlos, bajarlos y borrarlos. */
@Controller('store/accounting/bank-reconciliation/statements')
@UseGuards(PermissionsGuard)
export class BankStatementsController {
  constructor(
    private readonly statements: BankStatementsService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:accounting:bank_reconciliation:read')
  async list(@Query('bank_account_id', ParseIntPipe) bank_account_id: number) {
    return this.response_service.success(
      await this.statements.list(bank_account_id),
    );
  }

  @Get(':id/file')
  @Permissions('store:accounting:bank_reconciliation:read')
  async download(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(await this.statements.download(id));
  }

  @Delete(':id/file')
  @Permissions('store:accounting:bank_reconciliation:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeFile(@Param('id', ParseIntPipe) id: number): Promise<void> {
    await this.statements.removeFile(id);
  }
}
