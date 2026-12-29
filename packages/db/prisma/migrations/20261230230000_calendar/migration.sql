-- CreateEnum
CREATE TYPE "EventImpact" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('SCHEDULED', 'RELEASED', 'REVISED', 'DELAYED', 'CANCELLED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "RiskFlag" AS ENUM ('NORMAL', 'ELEVATED', 'BLOCKED');

-- AlterTable
ALTER TABLE "market_snapshots" ADD COLUMN     "macro_id" UUID;

-- CreateTable
CREATE TABLE "calendar_sources" (
    "provider" TEXT NOT NULL,
    "source" "DataSource" NOT NULL,
    "tracked_since" TIMESTAMPTZ(6),
    "last_success_at" TIMESTAMPTZ(6),
    "coverage_from" TIMESTAMPTZ(6),
    "coverage_to" TIMESTAMPTZ(6),
    "last_failure_at" TIMESTAMPTZ(6),
    "last_error" TEXT,

    CONSTRAINT "calendar_sources_pkey" PRIMARY KEY ("provider")
);

-- CreateTable
CREATE TABLE "economic_events" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,

    CONSTRAINT "economic_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "economic_event_versions" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "scheduled_at" TIMESTAMPTZ(6) NOT NULL,
    "released_at" TIMESTAMPTZ(6),
    "observed_at" TIMESTAMPTZ(6) NOT NULL,
    "forecast" DECIMAL(24,10),
    "previous" DECIMAL(24,10),
    "actual" DECIMAL(24,10),
    "impact" "EventImpact" NOT NULL,
    "status" "EventStatus" NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "document" JSONB NOT NULL,

    CONSTRAINT "economic_event_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "macro_snapshots" (
    "id" UUID NOT NULL,
    "as_of" TIMESTAMPTZ(6) NOT NULL,
    "risk_flag" "RiskFlag" NOT NULL,
    "blackout_until" TIMESTAMPTZ(6),
    "document" JSONB NOT NULL,
    "content_hash" TEXT NOT NULL,

    CONSTRAINT "macro_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "economic_events_provider_external_id_key" ON "economic_events"("provider", "external_id");

-- CreateIndex
CREATE INDEX "economic_event_versions_scheduled_at_idx" ON "economic_event_versions"("scheduled_at");

-- CreateIndex
CREATE UNIQUE INDEX "economic_event_versions_event_id_version_key" ON "economic_event_versions"("event_id", "version");

-- AddForeignKey
ALTER TABLE "market_snapshots" ADD CONSTRAINT "market_snapshots_macro_id_fkey" FOREIGN KEY ("macro_id") REFERENCES "macro_snapshots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "economic_events" ADD CONSTRAINT "economic_events_provider_fkey" FOREIGN KEY ("provider") REFERENCES "calendar_sources"("provider") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "economic_event_versions" ADD CONSTRAINT "economic_event_versions_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "economic_events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Constraints below are not expressible in schema.prisma.
ALTER TABLE "economic_event_versions" ADD CONSTRAINT "economic_event_versions_release_check" CHECK (
  (("status" IN ('RELEASED', 'REVISED')) = ("released_at" IS NOT NULL)) AND
  ("actual" IS NULL OR "released_at" IS NOT NULL) AND
  ("released_at" IS NULL OR "released_at" <= "observed_at") AND "version" >= 0);

CREATE TRIGGER "economic_events_append_only" BEFORE UPDATE OR DELETE ON "economic_events"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "economic_event_versions_append_only" BEFORE UPDATE OR DELETE ON "economic_event_versions"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "macro_snapshots_append_only" BEFORE UPDATE OR DELETE ON "macro_snapshots"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();

-- No proposal during a blackout, or without a calendar at all, whatever the application believes.
CREATE FUNCTION "refuse_blocked_candidate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "market_snapshots" s JOIN "macro_snapshots" m ON m."id" = s."macro_id"
    WHERE s."id" = NEW."snapshot_id" AND m."risk_flag" <> 'BLOCKED'
  ) THEN
    RAISE EXCEPTION 'entries are blocked by the economic calendar';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "strategy_candidates_not_blocked" BEFORE INSERT ON "strategy_candidates"
  FOR EACH ROW EXECUTE FUNCTION "refuse_blocked_candidate"();
