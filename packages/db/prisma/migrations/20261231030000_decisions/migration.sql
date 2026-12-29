-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('RUNNING', 'SUCCEEDED', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "DecisionAction" AS ENUM ('SELECT', 'WAIT');

-- CreateTable
CREATE TABLE "analysis_runs" (
    "id" UUID NOT NULL,
    "snapshot_id" UUID NOT NULL,
    "status" "RunStatus" NOT NULL DEFAULT 'RUNNING',
    "error_code" TEXT,
    "provider" TEXT,
    "model_id" TEXT,
    "prompt_version" TEXT,
    "prompt_hash" TEXT,
    "schema_version" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "latency_ms" INTEGER,
    "started_at" TIMESTAMPTZ(6) NOT NULL,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "analysis_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "llm_tool_calls" (
    "run_id" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "tool_name" TEXT NOT NULL,
    "accepted" BOOLEAN NOT NULL,
    "args_hash" TEXT NOT NULL,
    "result_hash" TEXT,
    "latency_ms" INTEGER NOT NULL,

    CONSTRAINT "llm_tool_calls_pkey" PRIMARY KEY ("run_id","ordinal")
);

-- CreateTable
CREATE TABLE "trade_decisions" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "snapshot_id" UUID NOT NULL,
    "action" "DecisionAction" NOT NULL,
    "candidate_id" UUID,
    "reason_code" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "evidence_ids" TEXT[],
    "decided_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "trade_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "analysis_runs_snapshot_id_key" ON "analysis_runs"("snapshot_id");

-- CreateIndex
CREATE INDEX "analysis_runs_status_started_at_idx" ON "analysis_runs"("status", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "analysis_runs_id_snapshot_id_key" ON "analysis_runs"("id", "snapshot_id");

-- CreateIndex
CREATE UNIQUE INDEX "trade_decisions_run_id_key" ON "trade_decisions"("run_id");

-- CreateIndex
CREATE UNIQUE INDEX "trade_decisions_run_id_snapshot_id_key" ON "trade_decisions"("run_id", "snapshot_id");

-- CreateIndex
CREATE UNIQUE INDEX "strategy_candidates_id_snapshot_id_key" ON "strategy_candidates"("id", "snapshot_id");

-- AddForeignKey
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_snapshot_id_fkey" FOREIGN KEY ("snapshot_id") REFERENCES "market_snapshots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "llm_tool_calls" ADD CONSTRAINT "llm_tool_calls_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "analysis_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade_decisions" ADD CONSTRAINT "trade_decisions_run_id_snapshot_id_fkey" FOREIGN KEY ("run_id", "snapshot_id") REFERENCES "analysis_runs"("id", "snapshot_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trade_decisions" ADD CONSTRAINT "trade_decisions_candidate_id_snapshot_id_fkey" FOREIGN KEY ("candidate_id", "snapshot_id") REFERENCES "strategy_candidates"("id", "snapshot_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Constraints below are not expressible in schema.prisma.
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_status_check" CHECK (
  (("status" = 'RUNNING') = ("finished_at" IS NULL)) AND
  (("status" = 'FAILED') = ("error_code" IS NOT NULL)) AND
  ("status" <> 'SUCCEEDED' OR ("model_id" IS NOT NULL AND "prompt_hash" IS NOT NULL)) AND
  ("status" <> 'SKIPPED' OR "model_id" IS NULL) AND
  "input_tokens" >= 0 AND "output_tokens" >= 0);
ALTER TABLE "trade_decisions" ADD CONSTRAINT "trade_decisions_action_check" CHECK (
  ("action" = 'SELECT') = ("candidate_id" IS NOT NULL) AND
  ("action" = 'SELECT') = ("reason_code" = 'SETUP_ELIGIBLE') AND
  ("action" = 'WAIT' OR cardinality("evidence_ids") > 0) AND
  char_length("summary") <= 1000);

CREATE TRIGGER "llm_tool_calls_append_only" BEFORE UPDATE OR DELETE ON "llm_tool_calls"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "trade_decisions_append_only" BEFORE UPDATE OR DELETE ON "trade_decisions"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();

-- A run is completed once and never touched again.
CREATE FUNCTION "refuse_run_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD."status" <> 'RUNNING' OR NEW."id" <> OLD."id" OR
     NEW."snapshot_id" <> OLD."snapshot_id" OR NEW."started_at" <> OLD."started_at" THEN
    RAISE EXCEPTION 'a finished analysis run is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "analysis_runs_immutable" BEFORE UPDATE OR DELETE ON "analysis_runs"
  FOR EACH ROW EXECUTE FUNCTION "refuse_run_change"();

-- A selection needs a successful run, complete data, no blackout and a proposal still valid,
-- whatever the application or the model believes.
CREATE FUNCTION "refuse_unsafe_selection"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."action" = 'SELECT' AND NOT EXISTS (
    SELECT 1 FROM "analysis_runs" r
      JOIN "market_snapshots" s ON s."id" = r."snapshot_id"
      JOIN "macro_snapshots" m ON m."id" = s."macro_id"
      JOIN "strategy_candidates" c ON c."id" = NEW."candidate_id" AND c."snapshot_id" = s."id"
    WHERE r."id" = NEW."run_id" AND r."status" = 'SUCCEEDED' AND s."status" = 'FRESH'
      AND m."risk_flag" <> 'BLOCKED' AND c."expires_at" > NEW."decided_at"
  ) THEN
    RAISE EXCEPTION 'this proposal may not be selected';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "trade_decisions_selectable" BEFORE INSERT ON "trade_decisions"
  FOR EACH ROW EXECUTE FUNCTION "refuse_unsafe_selection"();
