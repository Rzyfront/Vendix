import { PartialType } from '@nestjs/mapped-types';

import { CreateVendorSupportDocumentDto } from './create-vendor-support-document.dto';

export class UpdateVendorSupportDocumentDto extends PartialType(
  CreateVendorSupportDocumentDto,
) {}
