import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../../common/responses/response.service';
import { QueryThirdPartiesDto } from '../../../store/accounting/journal-entries/dto/query-journal-entry.dto';
import { OrgJournalEntriesService } from './journal-entries.service';

/**
 * FT2 · RT2.2: `GET organization/accounting/third-parties?search=` — terceros
 * de la organización por NIT o nombre (opcional `store_id` de la organización).
 */
@Controller('organization/accounting/third-parties')
@UseGuards(PermissionsGuard)
export class OrgThirdPartiesController {
  constructor(
    private readonly journalEntries: OrgJournalEntriesService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:accounting:journal_entries:read', 'reports:financial:read')
  async search(@Query() query: QueryThirdPartiesDto) {
    const result = await this.journalEntries.searchThirdParties(query);
    return this.responseService.success(result);
  }
}
