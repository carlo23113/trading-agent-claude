-- CreateEnum
CREATE TYPE "DataSource" AS ENUM ('SIMULATED', 'DEMO_BROKER');

-- CreateEnum
CREATE TYPE "Timeframe" AS ENUM ('M5', 'M15', 'H1', 'H4', 'D1');

-- CreateEnum
CREATE TYPE "SnapshotStatus" AS ENUM ('FRESH', 'STALE', 'INCOMPLETE');

-- CreateTable
CREATE TABLE "market_feeds" (
    "id" TEXT NOT NULL,
    "source" "DataSource" NOT NULL,
    "last_success_at" TIMESTAMPTZ(6),
    "last_failure_at" TIMESTAMPTZ(6),
    "last_error" TEXT,

    CONSTRAINT "market_feeds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "instrument_specs" (
    "id" UUID NOT NULL,
    "feed_id" TEXT NOT NULL,
    "canonical_symbol" TEXT NOT NULL,
    "broker_symbol" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "spec" JSONB NOT NULL,
    "captured_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "instrument_specs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bars" (
    "id" UUID NOT NULL,
    "feed_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "broker_symbol" TEXT NOT NULL,
    "tf" "Timeframe" NOT NULL,
    "open_at" TIMESTAMPTZ(6) NOT NULL,
    "close_at" TIMESTAMPTZ(6) NOT NULL,
    "available_at" TIMESTAMPTZ(6) NOT NULL,
    "open" DECIMAL(24,10) NOT NULL,
    "high" DECIMAL(24,10) NOT NULL,
    "low" DECIMAL(24,10) NOT NULL,
    "close" DECIMAL(24,10) NOT NULL,
    "tick_volume" INTEGER NOT NULL,
    "spread_points" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "recorded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bars_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quotes" (
    "id" UUID NOT NULL,
    "feed_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "broker_symbol" TEXT NOT NULL,
    "bid" DECIMAL(24,10) NOT NULL,
    "ask" DECIMAL(24,10) NOT NULL,
    "broker_at" TIMESTAMPTZ(6) NOT NULL,
    "received_at" TIMESTAMPTZ(6) NOT NULL,
    "sequence" BIGINT NOT NULL,

    CONSTRAINT "quotes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_snapshots" (
    "id" UUID NOT NULL,
    "feed_id" TEXT NOT NULL,
    "symbol" TEXT NOT NULL,
    "as_of" TIMESTAMPTZ(6) NOT NULL,
    "trigger_close_at" TIMESTAMPTZ(6) NOT NULL,
    "spec_id" UUID NOT NULL,
    "quote_id" UUID NOT NULL,
    "feature_version" TEXT NOT NULL,
    "status" "SnapshotStatus" NOT NULL,
    "document" JSONB NOT NULL,
    "content_hash" TEXT NOT NULL,

    CONSTRAINT "market_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "instrument_specs_feed_id_canonical_symbol_version_key" ON "instrument_specs"("feed_id", "canonical_symbol", "version");

-- CreateIndex
CREATE UNIQUE INDEX "bars_feed_id_symbol_tf_open_at_revision_key" ON "bars"("feed_id", "symbol", "tf", "open_at", "revision");

-- CreateIndex
CREATE INDEX "quotes_feed_id_symbol_broker_at_idx" ON "quotes"("feed_id", "symbol", "broker_at" DESC);

-- CreateIndex
CREATE INDEX "quotes_received_at_idx" ON "quotes"("received_at");

-- CreateIndex
CREATE UNIQUE INDEX "quotes_feed_id_symbol_sequence_key" ON "quotes"("feed_id", "symbol", "sequence");

-- CreateIndex
CREATE INDEX "market_snapshots_quote_id_idx" ON "market_snapshots"("quote_id");

-- CreateIndex
CREATE UNIQUE INDEX "market_snapshots_feed_id_symbol_trigger_close_at_key" ON "market_snapshots"("feed_id", "symbol", "trigger_close_at");

-- AddForeignKey
ALTER TABLE "instrument_specs" ADD CONSTRAINT "instrument_specs_feed_id_fkey" FOREIGN KEY ("feed_id") REFERENCES "market_feeds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bars" ADD CONSTRAINT "bars_feed_id_fkey" FOREIGN KEY ("feed_id") REFERENCES "market_feeds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_feed_id_fkey" FOREIGN KEY ("feed_id") REFERENCES "market_feeds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_snapshots" ADD CONSTRAINT "market_snapshots_feed_id_fkey" FOREIGN KEY ("feed_id") REFERENCES "market_feeds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_snapshots" ADD CONSTRAINT "market_snapshots_spec_id_fkey" FOREIGN KEY ("spec_id") REFERENCES "instrument_specs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_snapshots" ADD CONSTRAINT "market_snapshots_quote_id_fkey" FOREIGN KEY ("quote_id") REFERENCES "quotes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Constraints below are not expressible in schema.prisma.
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_price_check" CHECK ("bid" > 0 AND "bid" < "ask");
ALTER TABLE "bars" ADD CONSTRAINT "bars_price_check" CHECK (
  "low" > 0 AND "low" <= LEAST("open", "close") AND "high" >= GREATEST("open", "close"));
ALTER TABLE "bars" ADD CONSTRAINT "bars_time_check" CHECK (
  "close_at" > "open_at" AND "available_at" >= "close_at");
ALTER TABLE "bars" ADD CONSTRAINT "bars_counts_check" CHECK (
  "tick_volume" >= 0 AND "spread_points" >= 0 AND "revision" >= 0);
ALTER TABLE "market_snapshots" ADD CONSTRAINT "market_snapshots_time_check" CHECK (
  "trigger_close_at" <= "as_of");

-- Decision inputs are immutable once recorded.
CREATE FUNCTION "refuse_market_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;
CREATE TRIGGER "bars_append_only" BEFORE UPDATE OR DELETE ON "bars"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "instrument_specs_append_only" BEFORE UPDATE OR DELETE ON "instrument_specs"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "market_snapshots_append_only" BEFORE UPDATE OR DELETE ON "market_snapshots"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
-- Unreferenced quotes may be pruned, but never rewritten.
CREATE TRIGGER "quotes_no_update" BEFORE UPDATE ON "quotes"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
