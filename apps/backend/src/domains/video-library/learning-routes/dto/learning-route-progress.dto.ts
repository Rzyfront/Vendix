import { Equals, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import type { LearningProgressInput } from '../../../../common/learning-routes/learning-routes.contract';

/** La persona y la tienda salen de la sesión: mandarlas aquí se rechaza. */
export class LearningRouteProgressDto implements LearningProgressInput {
  @IsUUID()
  slide_key: string;

  @IsInt()
  @Min(0)
  @Max(86400)
  seconds: number;

  @IsOptional()
  @Equals(true)
  finished?: true;
}
