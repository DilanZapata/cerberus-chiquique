-- =====================================================================
-- Registro de TODAS las solicitudes al kiosco (exitosas y rechazadas).
--
-- Hasta ahora solo quedaban las marcas exitosas (time_logs): cuando alguien
-- digitaba mal la cedula, marcaba fuera de la sede o repetia una marca, el
-- sistema respondia el error y no quedaba ningun rastro. Aditiva: solo crea
-- una tabla nueva.
-- =====================================================================
CREATE TABLE IF NOT EXISTS "kiosk_attempts" (
  "id"               UUID NOT NULL,
  "company_id"       UUID,
  "user_id"          UUID,
  "channel"          TEXT NOT NULL,
  "identifier_kind"  TEXT NOT NULL,
  "identifier_shown" TEXT,
  "outcome"          TEXT NOT NULL,
  "http_status"      INTEGER NOT NULL,
  "response_message" TEXT NOT NULL,
  "log_type"         "time_log_type_enum",
  "logged_at"        TIMESTAMP(3),
  "work_site_name"   TEXT,
  "latitude"         DOUBLE PRECISION,
  "longitude"        DOUBLE PRECISION,
  "face_check"       TEXT,
  "face_distance"    DOUBLE PRECISION,
  "has_photo"        BOOLEAN NOT NULL DEFAULT false,
  "ip_address"       TEXT,
  "forwarded_for"    TEXT,
  "user_agent"       TEXT,
  "duration_ms"      INTEGER NOT NULL,
  "created_at"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "kiosk_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "kiosk_attempts_company_id_created_at_idx" ON "kiosk_attempts"("company_id", "created_at");
CREATE INDEX IF NOT EXISTS "kiosk_attempts_user_id_created_at_idx" ON "kiosk_attempts"("user_id", "created_at");
CREATE INDEX IF NOT EXISTS "kiosk_attempts_company_id_ip_address_idx" ON "kiosk_attempts"("company_id", "ip_address");

DO $$ BEGIN
  ALTER TABLE "kiosk_attempts" ADD CONSTRAINT "kiosk_attempts_company_id_fkey"
    FOREIGN KEY ("company_id") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "kiosk_attempts" ADD CONSTRAINT "kiosk_attempts_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
