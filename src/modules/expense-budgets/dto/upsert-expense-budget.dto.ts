import { Type } from 'class-transformer';
import { IsInt, IsNumber, Max, Min } from 'class-validator';

export class UpsertExpenseBudgetDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  categoriaGastoId: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(12)
  month: number;

  @Type(() => Number)
  @IsInt()
  @Min(2000)
  @Max(2100)
  year: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  monto: number;
}
