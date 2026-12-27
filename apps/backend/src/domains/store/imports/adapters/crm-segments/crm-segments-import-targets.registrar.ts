import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { CrmSegmentMembersService } from '../../../customers/crm/segments/crm-segment-members.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { CrmSegmentMembersImportTarget } from './crm-segment-members.import-target';

/**
 * Registers the segment members target of the universal importer (u3-20,
 * §5.3.3 «Segmentos CRM»). There is no legacy bulk handler to wrap: the
 * adapter calls the shared writer `CrmSegmentMembersService`.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit, imports `CustomerCrmModule` — which already exports
 * the service — and removes `crm_segment_members` from
 * `IMPORT_DEFERRED_KINDS`; then `prisma-singleton:audit`).
 */
@Injectable()
export class CrmSegmentsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly members: CrmSegmentMembersService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new CrmSegmentMembersImportTarget(this.prisma, this.members));
  }
}
