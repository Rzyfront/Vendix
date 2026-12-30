import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsDefined,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { LEARNING_LIMITS } from '../../../../../common/learning-routes/learning-routes.contract';
import { SaveLearningRouteDto } from '../../dto/learning-route.dto';

export class LearningAiTurnDto {
  @IsIn(['user', 'assistant'])
  role: 'user' | 'assistant';

  @IsString()
  @MaxLength(LEARNING_LIMITS.ai_instruction)
  text: string;
}

export class LearningAiRequestDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(LEARNING_LIMITS.ai_instruction)
  instruction: string;

  /** Vacío = toda la ruta. */
  @IsOptional()
  @IsUUID()
  slide_key: string | null;

  /** Lo que se ve en pantalla. No se guarda: solo es el punto de partida. */
  @IsDefined()
  @ValidateNested()
  @Type(() => SaveLearningRouteDto)
  draft: SaveLearningRouteDto;

  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => LearningAiTurnDto)
  history: LearningAiTurnDto[];
}

export class LearningMediaRequestDto {
  @IsIn(['audio', 'image'])
  kind: 'audio' | 'image';

  @IsUUID()
  slide_key: string;

  @IsOptional()
  @IsString()
  @MaxLength(LEARNING_LIMITS.image_prompt)
  prompt?: string;
}
