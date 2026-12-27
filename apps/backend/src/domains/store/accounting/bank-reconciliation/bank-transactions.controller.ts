import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { UseGuards, UseInterceptors, UploadedFile } from '@nestjs/common';
import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { StatementOptions } from './bank-statements.service';
import { BankTransactionsService } from './bank-transactions.service';
import { BulkUploadLogsService } from '../../bulk-uploads/bulk-upload-logs.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { QueryBankTransactionDto } from './dto/query-bank-transaction.dto';
import { AgentImportGuard } from '../../imports/vex/agent-import.guard';

/** Los campos del formulario llegan como texto (QUI-1330). */
function readStatementOptions(
  form: Record<string, unknown> = {},
): StatementOptions {
  const text = (key: string) =>
    typeof form[key] === 'string' && form[key] !== ''
      ? (form[key] as string)
      : undefined;
  const money = (key: string) => {
    const value = text(key);
    if (value === undefined) return undefined;
    const amount = Number(value);
    if (!Number.isFinite(amount) || Math.abs(amount) >= 1e10) {
      throw new VendixHttpException(
        ErrorCodes.BANK_STATEMENT_NOT_CONFIRMED,
        'Revisa el saldo inicial y el saldo final.',
      );
    }
    return amount;
  };
  const count = (key: string) => {
    const value = Number(text(key) ?? NaN);
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  };
  return {
    password: text('password')?.slice(0, 128),
    opening_balance: money('opening_balance'),
    closing_balance: money('closing_balance'),
    include_similar: text('include_similar') === 'true',
    similar_seen: count('similar_seen'),
  };
}

@Controller('store/accounting/bank-reconciliation/transactions')
@UseGuards(PermissionsGuard)
export class BankTransactionsController {
  constructor(
    private readonly bank_transactions_service: BankTransactionsService,
    private readonly response_service: ResponseService,
    private readonly bulk_upload_logs: BulkUploadLogsService,
  ) {}

  @Get()
  @Permissions('store:accounting:bank_reconciliation:read')
  async findAll(@Query() query_dto: QueryBankTransactionDto) {
    const result = await this.bank_transactions_service.findAll(query_dto);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Post('import')
  @AgentImportGuard('accounting', { context: 'bank_statement' })
  @Permissions('store:accounting:bank_reconciliation:create')
  @UseInterceptors(FileInterceptor('file'))
  @HttpCode(HttpStatus.CREATED)
  async importStatement(
    @UploadedFile() file: Express.Multer.File,
    @Body('bank_account_id') bank_account_id: string,
    @Body('column_mapping') column_mapping?: string,
    @Body() form?: Record<string, unknown>,
  ) {
    const options = readStatementOptions(form);
    if (form?.read_with_ai === 'true') {
      return this.response_service.success(
        await this.bank_transactions_service.startAiReading(
          +bank_account_id,
          file.buffer,
          file.originalname,
          options,
        ),
      );
    }
    const result = await this.bank_transactions_service.importStatement(
      +bank_account_id,
      file.buffer,
      file.originalname,
      column_mapping,
      options,
    );
    // QUI-1004 — una fila en el registro de cargas masivas de la tienda. Los
    // movimientos ya importados antes cuentan como omitidos; las líneas que
    // el parser no pudo leer, como error.
    const file_info = await this.bulk_upload_logs.describeFile(
      'bank_statements',
      file.buffer,
      file.originalname,
    );
    const parse_errors = Array.isArray(result.errors)
      ? result.errors.length
      : 0;
    await this.bulk_upload_logs.trackUpload('bank_statements', file_info, {
      total: result.total_parsed + parse_errors,
      successful: result.imported,
      failed: parse_errors,
      skipped: result.duplicates_skipped,
    });
    return this.response_service.success(
      result,
      'Statement imported successfully',
    );
  }

  @Post('import/preview')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @Permissions('store:accounting:bank_reconciliation:read')
  @UseInterceptors(FileInterceptor('file'))
  async previewImport(
    @UploadedFile() file: Express.Multer.File,
    @Body('bank_account_id') bank_account_id: string,
    @Body('column_mapping') column_mapping?: string,
    @Body() form?: Record<string, unknown>,
  ) {
    const result = await this.bank_transactions_service.previewImport(
      +bank_account_id,
      file.buffer,
      file.originalname,
      column_mapping,
      readStatementOptions(form),
    );
    // QUI-1004 — aviso si esta tienda ya importó este mismo extracto.
    const file_info = await this.bulk_upload_logs.describeFile(
      'bank_statements',
      file.buffer,
      file.originalname,
    );
    return this.response_service.success({ ...result, ...file_info });
  }

  @Delete(':id')
  @Permissions('store:accounting:bank_reconciliation:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string) {
    await this.bank_transactions_service.remove(+id);
    return this.response_service.success(
      null,
      'Transaction deleted successfully',
    );
  }
}
