import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

/** Tope técnico: el límite real y su frase los pone el servicio. */
const RAW_TEXT_MAX = 10_000;

/** La persona y la tienda salen de la sesión: ninguna entrada las recibe. */
export class LearningCommunityQueryDto {
  @IsOptional()
  @IsUUID()
  cursor?: string;
}

export class LearningRatingDto {
  @IsInt()
  @Min(1)
  @Max(5)
  stars: number;
}

export class LearningCommentDto {
  @IsString()
  @MaxLength(RAW_TEXT_MAX)
  body: string;
}

export class LearningQuestionDto {
  @IsString()
  @MaxLength(RAW_TEXT_MAX)
  body: string;

  @IsOptional()
  @IsUUID()
  slide_key?: string;
}
