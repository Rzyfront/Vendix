import {
  Controller,
  Post,
  Get,
  Patch,
  Body,
  Param,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { RouteFlowService } from './route-flow.service';
import { RouteSheetScannerService } from './route-sheet-scanner.service';
import { DispatchRoutesService } from '../dispatch-routes.service';
import { AiScanJobService } from '@common/ai-scan-jobs/ai-scan-job.service';
import {
  CloseDispatchRouteDto,
  QuickCloseDto,
  QuickClosePreviewDto,
  ReleaseStopDto,
  ReorderStopsDto,
  SettleStopDto,
  VoidDispatchRouteDto,
  RouteSerialsDto,
} from '../dto';
import {
  ConfirmRouteSheetDto,
  RouteSheetScanResult,
} from './dto/scan-route-sheet.dto';
import { plainToInstance } from 'class-transformer';
import { ValidationError, validateSync } from 'class-validator';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../../common/decorators/industry-module.decorator';

interface RouteRequestUser {
  roles?: string[];
  permissions?: Array<{ name?: string; status?: string }>;
}

/**
 * The quick close also settles and releases stops, so it asks for the same
 * permissions those endpoints ask (`PermissionsGuard` only checks one of the
 * listed names): nobody closes here a route they could not close stop by stop.
 * The preview asks for them too, so the user finds out before filling the table.
 */
function assertMayQuickClose(
  user: RouteRequestUser | undefined,
  dto: QuickClosePreviewDto,
): void {
  if (user?.roles?.includes('super_admin')) return;
  const may = (name: string) =>
    (user?.permissions ?? []).some(
      (p) => p.status === 'active' && p.name === name,
    );
  if (!may('store:dispatch_routes:settle')) {
    throw new VendixHttpException(
      ErrorCodes.AUTH_PERM_001,
      'No tienes permiso para registrar las paradas de la ruta, y el cierre rápido las registra todas.',
    );
  }
  if (
    dto.stops?.some((s) => s.action === 'release') &&
    !may('store:dispatch_routes:release_stop')
  ) {
    throw new VendixHttpException(
      ErrorCodes.AUTH_PERM_001,
      'No tienes permiso para sacar remisiones y dejarlas para otra ruta.',
    );
  }
}

@Controller('store/dispatch-routes')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('orders_dispatch_routes')
export class RouteFlowController {
  constructor(
    private readonly routeFlowService: RouteFlowService,
    private readonly routeSheetScanner: RouteSheetScannerService,
    private readonly dispatchRoutesService: DispatchRoutesService,
    private readonly aiScanJobs: AiScanJobService,
    private readonly responseService: ResponseService,
  ) {}

  @Post(':id/dispatch')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:dispatch')
  async dispatch(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto?: RouteSerialsDto,
  ) {
    const result = await this.routeFlowService.dispatch(
      id,
      undefined,
      dto?.item_serials,
    );
    return this.responseService.success(result, 'Ruta despachada');
  }

  @Post(':id/stops/:stopId/start')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:settle')
  async startStop(
    @Param('id', ParseIntPipe) id: number,
    @Param('stopId', ParseIntPipe) stopId: number,
  ) {
    const result = await this.routeFlowService.startStop(id, stopId);
    return this.responseService.success(result, 'Parada iniciada');
  }

  @Post(':id/stops/:stopId/settle')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:settle')
  async settleStop(
    @Param('id', ParseIntPipe) id: number,
    @Param('stopId', ParseIntPipe) stopId: number,
    @Body() dto: SettleStopDto,
  ) {
    const result = await this.routeFlowService.settleStop(id, stopId, dto);
    return this.responseService.success(result, 'Parada liquidada');
  }

  @Post(':id/stops/:stopId/release')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:release_stop')
  async releaseStop(
    @Param('id', ParseIntPipe) id: number,
    @Param('stopId', ParseIntPipe) stopId: number,
    @Body() dto: ReleaseStopDto,
  ) {
    const result = await this.routeFlowService.releaseStop(id, stopId, dto);
    return this.responseService.success(
      result,
      'Parada liberada para reasignación',
    );
  }

  /**
   * Reorder the not-yet-delivered stops of a route (apply the map's suggested
   * shortest-path order). Only allowed while the route is editable
   * (`draft` / `dispatched`). Reordering is a route-composition edit, so it
   * uses the `:update` permission (like add/remove stops), not `:settle`
   * (which governs per-stop delivery/collection).
   */
  @Patch(':id/stops/reorder')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:update')
  async reorderStops(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ReorderStopsDto,
  ) {
    const result = await this.routeFlowService.reorderStops(id, dto);
    return this.responseService.success(
      result,
      'Orden de paradas actualizado',
    );
  }

  @Get(':id/close-options')
  @Permissions('store:dispatch_routes:close')
  async closeOptions(@Param('id', ParseIntPipe) id: number) {
    const result = await this.routeFlowService.getCloseOptions(id);
    return this.responseService.success(result, 'Opciones de cierre');
  }

  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:close')
  async close(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CloseDispatchRouteDto,
  ) {
    const result = await this.routeFlowService.close(id, dto);
    return this.responseService.success(result, 'Ruta cerrada');
  }

  /**
   * QUI-1376 — quick close, step 1: figures of closing the whole route with
   * these choices. Reads only.
   */
  @Post(':id/quick-close/preview')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:close')
  async previewQuickClose(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: QuickClosePreviewDto,
    @Req() req: { user?: RouteRequestUser },
  ) {
    assertMayQuickClose(req?.user, dto);
    const result = await this.routeFlowService.previewQuickClose(id, dto);
    return this.responseService.success(result, 'Vista previa del cierre');
  }

  /** QUI-1376 — quick close, step 2: settle everything and close, all or nothing. */
  @Post(':id/quick-close')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:close')
  async quickClose(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: QuickCloseDto,
    @Req() req: { user?: RouteRequestUser },
  ) {
    assertMayQuickClose(req?.user, dto);
    const result = await this.routeFlowService.quickClose(id, dto);
    return this.responseService.success(
      result,
      result.already_closed ? 'La ruta ya estaba cerrada' : 'Ruta cerrada',
    );
  }

  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:void')
  async void(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: VoidDispatchRouteDto,
  ) {
    const result = await this.routeFlowService.void(id, dto);
    return this.responseService.success(result, 'Ruta anulada');
  }

  @Post(':id/pdf')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:print')
  async generatePdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
  ) {
    const buffer = await this.routeFlowService.generatePdf(id);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="ruta-${id}.pdf"`,
      'Content-Length': buffer.length.toString(),
    });
    res.end(buffer);
  }

  // ===== Route-sheet AI scanner =====

  @Post(':id/scan/async')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('store:dispatch_routes:update')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 15 * 1024 * 1024 },
    }),
  )
  async scanRouteSheetAsync(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    this.routeSheetScanner.assertValidFile(file);
    // 404 existente de la tienda (findOne es store-scoped) antes de encolar.
    await this.dispatchRoutesService.findOne(id);
    const { job_id } = await this.aiScanJobs.enqueue(
      'route_sheet',
      [this.routeSheetScanner.toScanFile(file)],
      { route_id: id },
    );
    return this.responseService.success({ job_id }, 'Escaneo encolado');
  }

  @Post(':id/scan/match')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:update')
  async matchRouteSheet(
    @Param('id', ParseIntPipe) id: number,
    @Body() scan: RouteSheetScanResult,
  ) {
    const result = await this.routeSheetScanner.matchStops(id, scan);
    return this.responseService.success(
      result,
      'Coincidencias de paradas encontradas',
    );
  }

  @Post(':id/scan/confirm')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:dispatch_routes:update')
  @UseInterceptors(FileInterceptor('file'))
  async confirmRouteSheet(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    // Multipart transport: pull the JSON-encoded `stops` and `scan_result`
    // fields off the raw request body and parse them here. @Body() with
    // `ConfirmRouteSheetDto` would arrive as a flat object whose `stops`
    // is a string (not yet parsed) and `class-validator`'s @Transform
    // decorators only fire for JSON bodies, not multipart/form-data.
    @Body() raw: Record<string, unknown>,
  ) {
    const dto = this.parseConfirmDto(raw);
    const result = await this.routeSheetScanner.confirmAndSettle(
      id,
      file,
      dto,
    );
    return this.responseService.success(
      result,
      'Ruta liquidada desde escaneo',
    );
  }

  /**
   * Build a `ConfirmRouteSheetDto` from a multipart body. The frontend
   * sends the `stops` array and the `scan_result` object as JSON-encoded
   * strings (FormData cannot carry structured payloads natively).
   *
   * The global `ValidationPipe` does not run on a raw `Record` body, so the DTO
   * is validated HERE with class-validator: an amount, id or text out of the
   * column range is a 400 `RTSCAN_CONFIRM_INVALID` before anything is written
   * (never a Prisma P2020 in the middle of the settle).
   */
  private parseConfirmDto(raw: Record<string, unknown>): ConfirmRouteSheetDto {
    const parseJson = (value: unknown, field: string) => {
      if (typeof value !== 'string') return value;
      if (value.length === 0) return undefined;
      try {
        return JSON.parse(value);
      } catch {
        throw new VendixHttpException(
          ErrorCodes.RTSCAN_CONFIRM_INVALID,
          `No se aplicó ningún cambio: el campo ${field} no es un JSON válido.`,
        );
      }
    };

    const stopsRaw = parseJson(raw['stops'], 'stops');
    const scanRaw = parseJson(raw['scan_result'], 'scan_result');

    const dto = plainToInstance(ConfirmRouteSheetDto, {
      stops: stopsRaw ?? [],
      scan_result: scanRaw ?? undefined,
    });
    const errors = validateSync(dto, { whitelist: true });
    const messages = this.flattenValidation(errors);
    // `scan_result` is the raw AI answer (kept as JSON); only its confidence is
    // written to a column (`scan_confidence`, a 0-100 percentage stored 0-1).
    const confidence = (dto.scan_result as { confidence?: unknown } | undefined)
      ?.confidence;
    if (confidence !== undefined && confidence !== null && confidence !== '') {
      const pct = Number(confidence);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        messages.push('scan_result.confidence: debe estar entre 0 y 100');
      }
    }
    if (messages.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.RTSCAN_CONFIRM_INVALID,
        `No se aplicó ningún cambio: ${messages.join('; ')}`,
      );
    }
    return dto;
  }

  /** class-validator errors → "stops.0.collected_amount: …" messages. */
  private flattenValidation(errors: ValidationError[], prefix = ''): string[] {
    const out: string[] = [];
    for (const e of errors) {
      const path = prefix ? `${prefix}.${e.property}` : e.property;
      for (const msg of Object.values(e.constraints ?? {})) {
        out.push(`${path}: ${msg}`);
      }
      if (e.children?.length) out.push(...this.flattenValidation(e.children, path));
    }
    return out;
  }
}
