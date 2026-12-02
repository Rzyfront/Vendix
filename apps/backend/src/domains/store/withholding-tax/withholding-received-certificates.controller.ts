import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { HARD_MAX_FILE_BYTES } from '../documents/documents.constants';
import { ReceivedCertificatesQueryDto } from './dto/received-certificates-query.dto';
import { WithholdingReceivedCertificatesService } from './withholding-received-certificates.service';

/**
 * QUI-576 — withholding certificates received from withholding agent
 * customers, linked to the sale. Unlike `WithholdingTaxController`, the
 * `PermissionsGuard` is applied here so the keys below are really enforced.
 *
 * Permissions reuse existing keys (no seed): attaching is allowed to whoever
 * creates sales (the POS cashier, `store:orders:create`) or updates orders
 * (`store:orders:update`); the order flag asks the order's read permission;
 * the Finance list and its certificate download ask `withholding:read`, like the
 * other withholding views.
 */
@Controller('store/withholding-tax')
@UseGuards(PermissionsGuard)
export class WithholdingReceivedCertificatesController {
  constructor(
    private readonly service: WithholdingReceivedCertificatesService,
    private readonly response: ResponseService,
  ) {}

  @Get('received-certificates')
  @Permissions('withholding:read')
  async list(@Query() query: ReceivedCertificatesQueryDto) {
    const r = await this.service.listReceived(query);
    return this.response.paginated(r.data, r.total, r.page, r.limit);
  }

  /**
   * Finance download: guarded by `withholding:read` (not the order's read
   * permission), and only for a certificate filed in that order's dossier.
   */
  @Get('orders/:orderId/certificate/:fileId/download')
  @Permissions('withholding:read')
  async download(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('fileId', ParseIntPipe) fileId: number,
  ) {
    return this.response.success(
      await this.service.certificateDownload(orderId, fileId),
    );
  }

  @Get('orders/:orderId/certificate')
  @Permissions('store:orders:read')
  async orderStatus(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.response.success(await this.service.getOrderStatus(orderId));
  }

  @Post('orders/:orderId/certificate')
  @Permissions('store:orders:create', 'store:orders:update')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: HARD_MAX_FILE_BYTES } }),
  )
  async upload(
    @Param('orderId', ParseIntPipe) orderId: number,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.response.success(
      await this.service.uploadForOrder(orderId, file),
      'Certificado de retención adjuntado',
    );
  }
}
