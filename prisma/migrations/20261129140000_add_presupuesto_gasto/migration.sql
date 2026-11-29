-- CreateTable
CREATE TABLE "presupuesto_gasto" (
    "id" BIGSERIAL NOT NULL,
    "empresa_id" BIGINT NOT NULL,
    "categoria_gasto_id" BIGINT NOT NULL,
    "month" INTEGER NOT NULL,
    "year" INTEGER NOT NULL,
    "monto" DECIMAL(12,2) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "presupuesto_gasto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "presupuesto_gasto_empresa_id_categoria_gasto_id_month_year_key" ON "presupuesto_gasto"("empresa_id", "categoria_gasto_id", "month", "year");

-- CreateIndex
CREATE INDEX "presupuesto_gasto_empresa_id_year_month_idx" ON "presupuesto_gasto"("empresa_id", "year", "month");

-- AddForeignKey
ALTER TABLE "presupuesto_gasto" ADD CONSTRAINT "presupuesto_gasto_empresa_id_fkey" FOREIGN KEY ("empresa_id") REFERENCES "empresa"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "presupuesto_gasto" ADD CONSTRAINT "presupuesto_gasto_categoria_gasto_id_fkey" FOREIGN KEY ("categoria_gasto_id") REFERENCES "categoria_gasto"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Modulo disponible en todos los planes
INSERT INTO "plan_modulo" ("plan_codigo", "module_key", "enabled")
SELECT "plan_codigo", 'presupuestos-gastos', true FROM "plan"
ON CONFLICT ("plan_codigo", "module_key") DO NOTHING;

-- Habilitar el modulo en todas las empresas existentes
INSERT INTO "empresa_modulo_plan" ("empresa_id", "module_key", "enabled")
SELECT "id", 'presupuestos-gastos', true FROM "empresa"
ON CONFLICT ("empresa_id", "module_key") DO NOTHING;

-- Asignar el modulo a los usuarios existentes
INSERT INTO "empresa_usuario_modulo" ("empresa_usuario_id", "module_key")
SELECT "id", 'presupuestos-gastos' FROM "empresa_usuario"
ON CONFLICT ("empresa_usuario_id", "module_key") DO NOTHING;
