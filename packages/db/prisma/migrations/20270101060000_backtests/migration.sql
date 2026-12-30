-- CreateEnum
CREATE TYPE "BacktestState" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "datasets" (
    "id" UUID NOT NULL,
    "uri" TEXT NOT NULL,
    "checksum" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "from_at" TIMESTAMPTZ(6) NOT NULL,
    "to_at" TIMESTAMPTZ(6) NOT NULL,
    "manifest" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "datasets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "backtest_runs" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "state" "BacktestState" NOT NULL DEFAULT 'QUEUED',
    "config" JSONB NOT NULL,
    "config_hash" TEXT NOT NULL,
    "progress_pct" INTEGER NOT NULL DEFAULT 0,
    "heartbeat_at" TIMESTAMPTZ(6),
    "dataset_id" UUID,
    "code_version" TEXT,
    "report" JSONB,
    "report_hash" TEXT,
    "error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "backtest_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "backtest_trades" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "segment" TEXT NOT NULL,
    "chooser" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "side" "TradeSide" NOT NULL,
    "quantity" DECIMAL(24,10) NOT NULL,
    "entry_at" TIMESTAMPTZ(6) NOT NULL,
    "entry_price" DECIMAL(24,10) NOT NULL,
    "exit_at" TIMESTAMPTZ(6) NOT NULL,
    "exit_price" DECIMAL(24,10) NOT NULL,
    "initial_risk" DECIMAL(24,10) NOT NULL,
    "net_pnl" DECIMAL(24,10) NOT NULL,
    "exit_reason" TEXT NOT NULL,
    "document" JSONB NOT NULL,

    CONSTRAINT "backtest_trades_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "datasets_uri_checksum_key" ON "datasets"("uri", "checksum");

-- CreateIndex
CREATE INDEX "backtest_runs_owner_id_id_idx" ON "backtest_runs"("owner_id", "id");

-- CreateIndex
CREATE INDEX "backtest_runs_state_idx" ON "backtest_runs"("state");

-- CreateIndex
CREATE UNIQUE INDEX "backtest_trades_run_id_segment_chooser_ordinal_key" ON "backtest_trades"("run_id", "segment", "chooser", "ordinal");

-- AddForeignKey
ALTER TABLE "backtest_runs" ADD CONSTRAINT "backtest_runs_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "backtest_runs" ADD CONSTRAINT "backtest_runs_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "datasets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "backtest_trades" ADD CONSTRAINT "backtest_trades_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "backtest_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Constraints below are not expressible in schema.prisma.
ALTER TABLE "datasets" ADD CONSTRAINT "datasets_check" CHECK (
  "source" = 'SIMULATED' AND "from_at" < "to_at" AND "checksum" ~ '^[a-f0-9]{64}$');
ALTER TABLE "backtest_runs" ADD CONSTRAINT "backtest_runs_check" CHECK (
  "progress_pct" BETWEEN 0 AND 100 AND
  ("state" = 'SUCCEEDED') = ("report" IS NOT NULL) AND
  ("state" = 'SUCCEEDED') = ("report_hash" IS NOT NULL AND "dataset_id" IS NOT NULL) AND
  ("state" = 'FAILED') = ("error" IS NOT NULL) AND
  ("state" IN ('SUCCEEDED', 'FAILED')) = ("finished_at" IS NOT NULL));
ALTER TABLE "backtest_trades" ADD CONSTRAINT "backtest_trades_check" CHECK (
  "quantity" > 0 AND "initial_risk" > 0 AND "entry_at" < "exit_at" AND
  "segment" IN ('TRAIN', 'VALIDATION', 'TEST') AND "chooser" IN ('RULE', 'MODEL'));

-- One at a time per owner, so a queue cannot build up by accident.
CREATE UNIQUE INDEX "backtest_runs_one_active" ON "backtest_runs"("owner_id")
  WHERE "state" IN ('QUEUED', 'RUNNING');

CREATE TRIGGER "datasets_append_only" BEFORE UPDATE OR DELETE ON "datasets"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "backtest_trades_append_only" BEFORE UPDATE OR DELETE ON "backtest_trades"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();

-- A finished run is evidence, including a disappointing one. What was asked never changes.
CREATE FUNCTION "refuse_backtest_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD."state" IN ('SUCCEEDED', 'FAILED') THEN
    RAISE EXCEPTION 'a finished backtest cannot be changed, and none can be deleted';
  END IF;
  IF (NEW."owner_id", NEW."config", NEW."config_hash", NEW."created_at")
     IS DISTINCT FROM (OLD."owner_id", OLD."config", OLD."config_hash", OLD."created_at") THEN
    RAISE EXCEPTION 'the configuration of a backtest cannot be changed';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "backtest_runs_final" BEFORE UPDATE OR DELETE ON "backtest_runs"
  FOR EACH ROW EXECUTE FUNCTION "refuse_backtest_change"();
