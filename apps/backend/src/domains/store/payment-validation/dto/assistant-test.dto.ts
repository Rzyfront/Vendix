import { IsISO8601 } from 'class-validator';

/** «Probar»: moment the button was pressed (ISO 8601); the service limits it to the last 24 hours. */
export class AssistantTestQueryDto {
  @IsISO8601()
  since!: string;
}
