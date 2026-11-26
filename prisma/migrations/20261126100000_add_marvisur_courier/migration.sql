-- Agrega Marvisur como proveedor de agencias y courier de envio.
ALTER TYPE "AgenciaCourierProveedor" ADD VALUE IF NOT EXISTS 'MARVISUR';
ALTER TYPE "VentaEnvioAgencia" ADD VALUE IF NOT EXISTS 'MARVISUR';
