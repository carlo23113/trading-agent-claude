-- CreateEnum
CREATE TYPE "EvaluationOutcome" AS ENUM ('CANDIDATE', 'NO_SETUP', 'NOT_ELIGIBLE', 'DISABLED');

-- CreateEnum
CREATE TYPE "TradeSide" AS ENUM ('BUY', 'SELL');

-- AlterTable
ALTER TABLE "market_snapshots" ADD COLUMN     "health" JSONB,
ADD COLUMN     "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "strategies" (
    "id" UUID NOT NULL,
    "strategy_key" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT NOT NULL,
    "params_json" JSONB NOT NULL,
    "code_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "strategies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "strategy_evaluations" (
    "id" UUID NOT NULL,
    "snapshot_id" UUID NOT NULL,
    "strategy_id" UUID NOT NULL,
    "outcome" "EvaluationOutcome" NOT NULL,
    "reasons" TEXT[],
    "evidence_json" JSONB NOT NULL,

    CONSTRAINT "strategy_evaluations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "strategy_candidates" (
    "id" UUID NOT NULL,
    "evaluation_id" UUID NOT NULL,
    "snapshot_id" UUID NOT NULL,
    "strategy_id" UUID NOT NULL,
    "candidate_fingerprint" TEXT NOT NULL,
    "side" "TradeSide" NOT NULL,
    "entry_min" DECIMAL(24,10) NOT NULL,
    "entry_max" DECIMAL(24,10) NOT NULL,
    "sl" DECIMAL(24,10) NOT NULL,
    "tp" DECIMAL(24,10) NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "document" JSONB NOT NULL,

    CONSTRAINT "strategy_candidates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "strategies_strategy_key_version_key" ON "strategies"("strategy_key", "version");

-- CreateIndex
CREATE UNIQUE INDEX "strategy_evaluations_snapshot_id_strategy_id_key" ON "strategy_evaluations"("snapshot_id", "strategy_id");

-- CreateIndex
CREATE UNIQUE INDEX "strategy_evaluations_id_snapshot_id_strategy_id_key" ON "strategy_evaluations"("id", "snapshot_id", "strategy_id");

-- CreateIndex
CREATE UNIQUE INDEX "strategy_candidates_snapshot_id_strategy_id_candidate_finge_key" ON "strategy_candidates"("snapshot_id", "strategy_id", "candidate_fingerprint");

-- AddForeignKey
ALTER TABLE "strategy_evaluations" ADD CONSTRAINT "strategy_evaluations_snapshot_id_fkey" FOREIGN KEY ("snapshot_id") REFERENCES "market_snapshots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "strategy_evaluations" ADD CONSTRAINT "strategy_evaluations_strategy_id_fkey" FOREIGN KEY ("strategy_id") REFERENCES "strategies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "strategy_candidates" ADD CONSTRAINT "strategy_candidates_evaluation_id_snapshot_id_strategy_id_fkey" FOREIGN KEY ("evaluation_id", "snapshot_id", "strategy_id") REFERENCES "strategy_evaluations"("id", "snapshot_id", "strategy_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Constraints below are not expressible in schema.prisma.
ALTER TABLE "strategy_candidates" ADD CONSTRAINT "strategy_candidates_geometry_check" CHECK (
  "entry_min" > 0 AND "sl" > 0 AND "tp" > 0 AND "entry_min" <= "entry_max" AND (
    ("side" = 'BUY' AND "sl" < "entry_min" AND "tp" > "entry_max") OR
    ("side" = 'SELL' AND "sl" > "entry_max" AND "tp" < "entry_min")));

CREATE TRIGGER "strategy_evaluations_append_only" BEFORE UPDATE OR DELETE ON "strategy_evaluations"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "strategy_candidates_append_only" BEFORE UPDATE OR DELETE ON "strategy_candidates"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();

-- A disabled strategy cannot propose, whatever the application believes.
CREATE FUNCTION "refuse_disabled_candidate"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (SELECT "enabled" FROM "strategies" WHERE "id" = NEW."strategy_id" FOR SHARE) THEN
    RAISE EXCEPTION 'strategy is disabled';
  END IF;
  IF (SELECT "outcome" FROM "strategy_evaluations" WHERE "id" = NEW."evaluation_id") <> 'CANDIDATE' THEN
    RAISE EXCEPTION 'evaluation has no candidate';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "strategy_candidates_enabled" BEFORE INSERT ON "strategy_candidates"
  FOR EACH ROW EXECUTE FUNCTION "refuse_disabled_candidate"();

-- A version names exactly one behaviour, so only the switch can change.
CREATE FUNCTION "refuse_strategy_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR
     (to_jsonb(NEW) - 'enabled') IS DISTINCT FROM (to_jsonb(OLD) - 'enabled') THEN
    RAISE EXCEPTION 'a strategy version is immutable except for enabled';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "strategies_immutable" BEFORE UPDATE OR DELETE ON "strategies"
  FOR EACH ROW EXECUTE FUNCTION "refuse_strategy_change"();
