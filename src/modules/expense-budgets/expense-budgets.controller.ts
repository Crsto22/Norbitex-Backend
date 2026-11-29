import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequireModule } from '../../common/decorators/require-module.decorator';
import { ModuleAccessGuard } from '../../common/guards/module-access.guard';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { FindExpenseBudgetsQueryDto } from './dto/find-expense-budgets-query.dto';
import { UpdateExpenseBudgetDto } from './dto/update-expense-budget.dto';
import { UpsertExpenseBudgetDto } from './dto/upsert-expense-budget.dto';
import { ExpenseBudgetsService } from './expense-budgets.service';

@UseGuards(ModuleAccessGuard)
@RequireModule('presupuestos-gastos')
@Controller('gastos/presupuestos')
export class ExpenseBudgetsController {
  constructor(
    private readonly expenseBudgetsService: ExpenseBudgetsService,
  ) {}

  @Get()
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query() query: FindExpenseBudgetsQueryDto,
  ) {
    return this.expenseBudgetsService.findAll(this.getEmpresaId(user), query);
  }

  @Post()
  upsert(
    @CurrentUser() user: JwtPayload,
    @Body() dto: UpsertExpenseBudgetDto,
  ) {
    return this.expenseBudgetsService.upsert(this.getEmpresaId(user), dto);
  }

  @Patch(':id')
  update(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateExpenseBudgetDto,
  ) {
    return this.expenseBudgetsService.update(
      this.getEmpresaId(user),
      BigInt(id),
      dto,
    );
  }

  @Delete(':id')
  remove(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.expenseBudgetsService.remove(
      this.getEmpresaId(user),
      BigInt(id),
    );
  }

  private getEmpresaId(user: JwtPayload) {
    if (!user.empresaId) {
      throw new UnauthorizedException('El usuario no tiene empresa activa');
    }

    return BigInt(user.empresaId);
  }
}
