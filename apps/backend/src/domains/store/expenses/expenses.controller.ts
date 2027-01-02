import { withJobOrigin } from '../../../common/queue/job-origin';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { UseGuards, UseInterceptors, UploadedFile } from '@nestjs/common';
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  ParseIntPipe,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { AiJobMonitorService } from '../../../common/ai-scan-jobs/ai-job-monitor.service';
import { LEGACY_AI_SOURCES } from '../../../common/ai-scan-jobs/ai-scan-sources';
import { ExpensesService } from './expenses.service';
import { ExpenseFlowService } from './expense-flow/expense-flow.service';
import { ExpenseScannerService } from './expense-scanner.service';
import { ExpenseReceiptService } from './expense-receipt.service';
import { S3Service } from '../../../common/services/s3.service';
import {
  discardQueuedDocument,
  stashQueuedDocument,
} from '../../../common/ai-ingest/documents/queued-document';
import { EXPENSE_SCAN_MAX_BYTES } from './expense-ingest.profile';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  ExpenseScanJob,
  ExpenseScanJobStatus,
} from './expense-scan-job.interface';
import { ResponseService } from '../../../common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { QueryExpenseDto } from './dto/query-expense.dto';
import { CreateExpenseCategoryDto } from './dto/create-category.dto';
import { UpdateExpenseCategoryDto } from './dto/update-category.dto';
import { RefundExpenseDto } from './dto/refund-expense.dto';
import { PayExpenseDto } from './dto/pay-expense.dto';
import { ApproveExpenseDto } from './expense-flow/approve-expense.dto';

@Controller('store/expenses')
@UseGuards(PermissionsGuard)
export class ExpensesController {
  constructor(
    private readonly expenses_service: ExpensesService,
    private readonly expense_flow_service: ExpenseFlowService,
    private readonly expense_scanner_service: ExpenseScannerService,
    @InjectQueue('expense-scan')
    private readonly expense_scan_queue: Queue<ExpenseScanJob>,
    private readonly response_service: ResponseService,
    private readonly ai_monitor: AiJobMonitorService,
    private readonly s3_service: S3Service,
    private readonly expense_receipt_service: ExpenseReceiptService,
  ) {}

  @Get()
  @Permissions('store:expenses:read')
  async findAll(@Query() query_dto: QueryExpenseDto) {
    const result = await this.expenses_service.findAll(query_dto);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  // --- Static Routes (MUST be before :id) ---

  @Get('categories')
  @Permissions('store:expenses:read')
  async findAllCategories() {
    const result = await this.expenses_service.findAllCategories();
    return this.response_service.success(result);
  }

  @Post('categories')
  @Permissions('store:expenses:create')
  @HttpCode(HttpStatus.CREATED)
  async createCategory(@Body() create_dto: CreateExpenseCategoryDto) {
    const result = await this.expenses_service.createCategory(create_dto);
    return this.response_service.success(
      result,
      'Category created successfully',
    );
  }

  @Put('categories/:id')
  @Permissions('store:expenses:update')
  async updateCategory(
    @Param('id') id: string,
    @Body() update_dto: UpdateExpenseCategoryDto,
  ) {
    const result = await this.expenses_service.updateCategory(+id, update_dto);
    return this.response_service.success(
      result,
      'Category updated successfully',
    );
  }

  @Delete('categories/:id')
  @Permissions('store:expenses:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeCategory(@Param('id') id: string) {
    await this.expenses_service.removeCategory(+id);
    return this.response_service.success(null, 'Category deleted successfully');
  }

  @Get('summary')
  @Permissions('store:expenses:read')
  async getSummary(
    @Query('date_from') date_from?: string,
    @Query('date_to') date_to?: string,
  ) {
    const result = await this.expenses_service.getExpensesSummary(
      date_from,
      date_to,
    );
    return this.response_service.success(result);
  }

  /** QUI-1423: cajas abiertas y cuentas bancarias de las que puede salir un pago. */
  @Get('payment-sources')
  @Permissions('store:expenses:pay')
  async getPaymentSources() {
    const result = await this.expense_flow_service.paymentSources();
    return this.response_service.success(result);
  }

  @Post('scan')
  @Permissions('store:expenses:create')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(FileInterceptor('file'))
  async scanInvoice(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new VendixHttpException(ErrorCodes.INV_SCAN_NO_FILE);
    // ia-cargas F5a: tipo REAL por firma (no el mimetype del cliente) y tope
    // de tamaño antes de encolar; un archivo que no sirve es un problema del
    // documento (`AI_INGEST_INVALID_FILE`), no un incidente.
    if (file.size > EXPENSE_SCAN_MAX_BYTES) {
      throw new VendixHttpException(
        ErrorCodes.AI_INGEST_INVALID_FILE,
        'La factura debe pesar como máximo 10 MB.',
      );
    }
    const detected = this.expense_scanner_service.assertValidScanFile(file);

    // El buffer multer solo existe en el request: el original va a S3 (mismo
    // patrón que la cola `ai-scan`) y el job lleva solo la key. El worker lo
    // lee por páginas (`ExpenseScanProcessor`).
    const context = RequestContextService.getContext();
    const document = await stashQueuedDocument(this.s3_service, {
      kind: 'expense',
      file,
      detected,
      organizationId: context?.organization_id,
      storeId: context?.store_id,
    });
    const payload: ExpenseScanJob = {
      ...document,
      context: {
        store_id: context?.store_id,
        organization_id: context?.organization_id,
        user_id: context?.user_id,
        request_id: context?.request_id,
      },
    };

    try {
      const job = await this.expense_scan_queue.add('scan', withJobOrigin(payload, 'http:gastos/escanear-recibo'), {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 50 },
      });
      return this.response_service.success(
        { job_id: job.id! },
        'Escaneo de factura de gasto encolado',
      );
    } catch {
      // Nothing will read the S3 copy: drop it (best effort).
      await discardQueuedDocument(this.s3_service, document);
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_001);
    }
  }

  @Get('scan/:jobId')
  @Permissions('store:expenses:create')
  async getScanStatus(@Param('jobId') job_id: string) {
    const job = await this.expense_scan_queue.getJob(job_id);
    // Cross-tenant IDOR guard: BullMQ job ids are GLOBAL sequential integers on
    // a queue shared by every store, so `getJob(id)` alone lets store A read
    // store B's OCR result (supplier, NIT, amounts, matched category). Validate
    // the job's captured tenant against the caller's store context and return
    // the SAME 404 as an unknown/evicted job so we never leak that another
    // tenant's job exists. Uses AI_QUEUE_002 for parity with the dispatch-notes
    // receipt-scan status endpoint.
    const callerStoreId = RequestContextService.getContext()?.store_id;
    if (
      !job ||
      callerStoreId == null ||
      job.data?.context?.store_id !== callerStoreId
    ) {
      throw new VendixHttpException(ErrorCodes.AI_QUEUE_002);
    }

    const state = await job.getState();
    const status: ExpenseScanJobStatus = {
      status: state as ExpenseScanJobStatus['status'],
      result: job.returnvalue ?? undefined,
      error: job.failedReason ?? undefined,
    };
    // QUI-1020: additive AI-job meta (progress, timestamps, stall, failure class).
    return this.response_service.success({
      ...status,
      ...(await this.ai_monitor.describe(
        job,
        state,
        LEGACY_AI_SOURCES.expenseScan,
        job.data?.context,
        this.expense_scan_queue,
      )),
    });
  }

  // --- Parameter Routes (MUST be last) ---

  @Get(':id')
  @Permissions('store:expenses:read')
  async findOne(@Param('id') id: string) {
    const result = await this.expenses_service.findOne(+id);
    return this.response_service.success(result);
  }

  /** QUI-1369: short-lived private link to the receipt of an expense. */
  @Get(':id/receipt')
  @Permissions('store:expenses:read')
  async getReceipt(@Param('id', ParseIntPipe) id: number) {
    const result = await this.expense_receipt_service.getReceipt(id);
    return this.response_service.success(result);
  }

  /** QUI-1369: one page of a PDF receipt as an image, for the in-app viewer. */
  @Get(':id/receipt/pages/:page')
  @Permissions('store:expenses:read')
  async getReceiptPage(
    @Param('id', ParseIntPipe) id: number,
    @Param('page', ParseIntPipe) page: number,
  ) {
    const result = await this.expense_receipt_service.getPage(id, page);
    return this.response_service.success(result);
  }

  @Post()
  @Permissions('store:expenses:create')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() create_dto: CreateExpenseDto) {
    const result = await this.expenses_service.create(create_dto);
    return this.response_service.success(
      result,
      'Expense created successfully',
    );
  }

  @Put(':id')
  @Permissions('store:expenses:update')
  async update(@Param('id') id: string, @Body() update_dto: UpdateExpenseDto) {
    const result = await this.expenses_service.update(+id, update_dto);
    return this.response_service.success(
      result,
      'Expense updated successfully',
    );
  }

  @Post(':id/approve')
  @Permissions('store:expenses:approve')
  @HttpCode(HttpStatus.OK)
  async approve(
    @Param('id') id: string,
    @Body() approve_dto: ApproveExpenseDto,
  ) {
    const result = await this.expense_flow_service.approve(+id, approve_dto);
    return this.response_service.success(
      result,
      'Expense approved successfully',
    );
  }

  @Post(':id/reject')
  @Permissions('store:expenses:reject')
  @HttpCode(HttpStatus.OK)
  async reject(@Param('id') id: string) {
    const result = await this.expense_flow_service.reject(+id);
    return this.response_service.success(
      result,
      'Expense rejected successfully',
    );
  }

  @Post(':id/pay')
  @Permissions('store:expenses:pay')
  @HttpCode(HttpStatus.OK)
  async pay(@Param('id') id: string, @Body() pay_dto: PayExpenseDto) {
    const result = await this.expense_flow_service.pay(+id, pay_dto);
    return this.response_service.success(
      result,
      'Expense marked as paid successfully',
    );
  }

  @Post(':id/refund')
  @Permissions('store:expenses:refund')
  @HttpCode(HttpStatus.OK)
  async refund(@Param('id') id: string, @Body() refund_dto: RefundExpenseDto) {
    const result = await this.expense_flow_service.refund(
      +id,
      refund_dto.reason,
      refund_dto.cash_session_id,
    );
    return this.response_service.success(
      result,
      'Expense refunded successfully',
    );
  }

  @Post(':id/cancel')
  @Permissions('store:expenses:cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(@Param('id') id: string) {
    const result = await this.expense_flow_service.cancel(+id);
    return this.response_service.success(
      result,
      'Expense cancelled successfully',
    );
  }

  @Delete(':id')
  @Permissions('store:expenses:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id') id: string) {
    await this.expenses_service.remove(+id);
    return this.response_service.success(null, 'Expense deleted successfully');
  }
}
