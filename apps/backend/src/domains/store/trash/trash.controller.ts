import {
  Body, Controller, Delete, Get, HttpCode, Param, ParseEnumPipe, ParseIntPipe, Post, Query, UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { DeleteTrashItemDto, EmptyTrashDto, TrashQueryDto } from './dto/trash.dto';
import { TRASH_TYPES, type TrashType } from './trash-types';
import { TrashService } from './trash.service';

const TYPES = Object.fromEntries(TRASH_TYPES.map((type) => [type, type])) as Record<TrashType, TrashType>;

/** Recycle bin of the store (QUI-1530). Only owner and admin hold its permissions. */
@ApiTags('Store Trash')
@Controller('store/trash')
@UseGuards(PermissionsGuard)
export class TrashController {
  constructor(
    private readonly trash: TrashService,
    private readonly responses: ResponseService,
  ) {}

  @Get()
  @Permissions('store:trash:read')
  @ApiOperation({ summary: 'Ver lo que está en la papelera de reciclaje' })
  async list(@Query() query: TrashQueryDto) {
    return this.responses.success(await this.trash.list(query));
  }

  @Post('empty')
  @HttpCode(200)
  @Permissions('store:trash:delete')
  @ApiOperation({ summary: 'Vaciar la papelera: elimina definitivamente lo que no está en uso' })
  async empty(@Body() dto: EmptyTrashDto) {
    return this.responses.success(await this.trash.empty(dto.cursor));
  }

  @Delete(':type/:id')
  @Permissions('store:trash:delete')
  @ApiOperation({ summary: 'Eliminar definitivamente un elemento de la papelera' })
  async deleteOne(
    @Param('type', new ParseEnumPipe(TYPES)) type: TrashType,
    @Param('id', ParseIntPipe) id: number,
    @Body() _confirmation: DeleteTrashItemDto,
  ) {
    await this.trash.deleteOne(type, id);
    return this.responses.success(null, 'Eliminado definitivamente');
  }
}
