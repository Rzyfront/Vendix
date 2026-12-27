import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import {
  CreateReferenceDocumentDto,
  UpdateReferenceDocumentDto,
} from './dto/reference-document.dto';
import {
  MAX_DOCUMENT_BYTES,
  ReferenceDocumentsService,
  type UploadedDocument,
} from './reference-documents.service';

@Controller('superadmin/official-fiscal/documents')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class ReferenceDocumentsController {
  constructor(
    private readonly documents: ReferenceDocumentsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  async findAll() {
    return this.responseService.success(await this.documents.findAll());
  }

  @Post()
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_DOCUMENT_BYTES } }),
  )
  async create(
    @Body() dto: CreateReferenceDocumentDto,
    @UploadedFile() file: UploadedDocument | undefined,
  ) {
    return this.responseService.success(
      await this.documents.create(
        dto,
        file,
        RequestContextService.getContext()?.user_id ?? null,
      ),
    );
  }

  @Patch(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateReferenceDocumentDto,
  ) {
    return this.responseService.success(await this.documents.update(id, dto));
  }

  @Get(':id/download')
  async download(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.documents.getDownload(id));
  }

  @Delete(':id')
  async archive(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.documents.archive(id));
  }
}
