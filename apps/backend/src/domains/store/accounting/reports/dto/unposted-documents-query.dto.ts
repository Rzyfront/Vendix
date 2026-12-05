import { IsIn, IsOptional } from 'class-validator';
import { ReportQueryDto } from './report-query.dto';
import type { UnpostedDocumentType } from '../unposted-documents.service';

/** «Documentos sin asiento» of one fiscal period (RQ6.8). */
export class UnpostedDocumentsQueryDto extends ReportQueryDto {
  @IsOptional()
  @IsIn(['sales', 'purchases', 'payments'])
  type?: UnpostedDocumentType;
}
