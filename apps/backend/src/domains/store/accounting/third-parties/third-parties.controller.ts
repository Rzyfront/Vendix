import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../../common/responses/response.service';
import { JournalEntriesService } from '../journal-entries/journal-entries.service';
import { QueryThirdPartiesDto } from '../journal-entries/dto/query-journal-entry.dto';

/**
 * FT2 · RT2.2: `GET store/accounting/third-parties?search=` — terceros por NIT
 * o nombre para los filtros de asientos y el libro auxiliar. Solo de la
 * organización y de esta tienda (DT-32).
 */
@Controller('store/accounting/third-parties')
@UseGuards(PermissionsGuard)
export class ThirdPartiesController {
  constructor(
    private readonly journal_entries_service: JournalEntriesService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:accounting:journal_entries:read', 'store:accounting:reports:read')
  async search(@Query() query: QueryThirdPartiesDto) {
    const result = await this.journal_entries_service.searchThirdParties(query);
    return this.response_service.success(result);
  }
}
