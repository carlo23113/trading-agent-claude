-- CreateEnum
CREATE TYPE "RiskVerdict" AS ENUM ('APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "IntentOperation" AS ENUM ('OPEN', 'CLOSE', 'MODIFY_PROTECTION');

-- CreateEnum
CREATE TYPE "IntentState" AS ENUM ('APPROVED', 'DISPATCHING', 'ACKNOWLEDGED', 'PARTIAL', 'FILLED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ReservationState" AS ENUM ('ACTIVE', 'CONSUMED', 'RELEASED');

-- CreateEnum
CREATE TYPE "PositionStatus" AS ENUM ('OPEN_UNPROTECTED', 'OPEN_PROTECTED', 'CLOSED');

-- CreateEnum
CREATE TYPE "DealDirection" AS ENUM ('IN', 'OUT');

-- AlterTable
ALTER TABLE "control_state" ADD COLUMN     "flatten_requested_at" TIMESTAMPTZ(6),
ADD COLUMN     "reason" TEXT,
ADD COLUMN     "runner_id" TEXT,
ADD COLUMN     "runner_lease_until" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "risk_policies" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "limits_json" JSONB NOT NULL,
    "content_hash" TEXT NOT NULL,
    "approved_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "risk_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "risk_ledgers" (
    "account_id" UUID NOT NULL,
    "trading_day" CHAR(10) NOT NULL,
    "baseline_equity" DECIMAL(24,10) NOT NULL,
    "peak_equity" DECIMAL(24,10) NOT NULL,
    "equity" DECIMAL(24,10) NOT NULL,
    "balance" DECIMAL(24,10) NOT NULL,
    "margin_used" DECIMAL(24,10) NOT NULL,
    "margin_free" DECIMAL(24,10) NOT NULL,
    "entries_today" INTEGER NOT NULL DEFAULT 0,
    "consecutive_losses" INTEGER NOT NULL DEFAULT 0,
    "last_close_at" TIMESTAMPTZ(6),
    "marked_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "risk_ledgers_pkey" PRIMARY KEY ("account_id")
);

-- CreateTable
CREATE TABLE "risk_checks" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "decision_id" UUID NOT NULL,
    "policy_id" UUID NOT NULL,
    "verdict" "RiskVerdict" NOT NULL,
    "reasons" TEXT[],
    "budget" DECIMAL(24,10) NOT NULL,
    "quantity" DECIMAL(24,10),
    "estimated_loss" DECIMAL(24,10),
    "estimated_reward" DECIMAL(24,10),
    "margin" DECIMAL(24,10),
    "inputs_json" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "risk_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_intents" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "risk_check_id" UUID,
    "position_id" UUID,
    "operation" "IntentOperation" NOT NULL,
    "state" "IntentState" NOT NULL DEFAULT 'APPROVED',
    "idempotency_key" TEXT NOT NULL,
    "document" JSONB NOT NULL,
    "external_order_id" TEXT,
    "filled_quantity" DECIMAL(24,10) NOT NULL DEFAULT 0,
    "reasons" TEXT[],
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "order_intents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "intent_events" (
    "id" UUID NOT NULL,
    "intent_id" UUID NOT NULL,
    "from_state" "IntentState",
    "to_state" "IntentState" NOT NULL,
    "reasons" TEXT[],
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "intent_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "risk_reservations" (
    "intent_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "amount" DECIMAL(24,10) NOT NULL,
    "state" "ReservationState" NOT NULL DEFAULT 'ACTIVE',

    CONSTRAINT "risk_reservations_pkey" PRIMARY KEY ("intent_id")
);

-- CreateTable
CREATE TABLE "positions" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "external_position_identifier" TEXT NOT NULL,
    "open_intent_id" UUID NOT NULL,
    "side" "TradeSide" NOT NULL,
    "quantity" DECIMAL(24,10) NOT NULL,
    "opened_quantity" DECIMAL(24,10) NOT NULL,
    "avg_entry" DECIMAL(24,10) NOT NULL,
    "sl" DECIMAL(24,10),
    "tp" DECIMAL(24,10),
    "status" "PositionStatus" NOT NULL,
    "initial_risk" DECIMAL(24,10) NOT NULL,
    "realized_pnl" DECIMAL(24,10) NOT NULL,
    "exit_reason" TEXT,
    "opened_at" TIMESTAMPTZ(6) NOT NULL,
    "closed_at" TIMESTAMPTZ(6),

    CONSTRAINT "positions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deals" (
    "id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "external_deal_ticket" TEXT NOT NULL,
    "position_id" UUID NOT NULL,
    "direction" "DealDirection" NOT NULL,
    "quantity" DECIMAL(24,10) NOT NULL,
    "price" DECIMAL(24,10) NOT NULL,
    "profit" DECIMAL(24,10) NOT NULL,
    "commission" DECIMAL(24,10) NOT NULL,
    "reason" TEXT NOT NULL,
    "filled_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "deals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "simulator_accounts" (
    "account_id" UUID NOT NULL,
    "starting_balance" DECIMAL(24,10) NOT NULL,
    "state" JSONB NOT NULL,

    CONSTRAINT "simulator_accounts_pkey" PRIMARY KEY ("account_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "risk_policies_account_id_version_key" ON "risk_policies"("account_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "risk_checks_account_id_decision_id_key" ON "risk_checks"("account_id", "decision_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_intents_risk_check_id_key" ON "order_intents"("risk_check_id");

-- CreateIndex
CREATE UNIQUE INDEX "order_intents_idempotency_key_key" ON "order_intents"("idempotency_key");

-- CreateIndex
CREATE INDEX "order_intents_account_id_state_idx" ON "order_intents"("account_id", "state");

-- CreateIndex
CREATE INDEX "intent_events_intent_id_idx" ON "intent_events"("intent_id");

-- CreateIndex
CREATE INDEX "risk_reservations_account_id_state_idx" ON "risk_reservations"("account_id", "state");

-- CreateIndex
CREATE UNIQUE INDEX "positions_open_intent_id_key" ON "positions"("open_intent_id");

-- CreateIndex
CREATE UNIQUE INDEX "positions_account_id_external_position_identifier_key" ON "positions"("account_id", "external_position_identifier");

-- CreateIndex
CREATE UNIQUE INDEX "deals_account_id_external_deal_ticket_key" ON "deals"("account_id", "external_deal_ticket");

-- AddForeignKey
ALTER TABLE "risk_policies" ADD CONSTRAINT "risk_policies_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_ledgers" ADD CONSTRAINT "risk_ledgers_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_checks" ADD CONSTRAINT "risk_checks_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_checks" ADD CONSTRAINT "risk_checks_decision_id_fkey" FOREIGN KEY ("decision_id") REFERENCES "trade_decisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_checks" ADD CONSTRAINT "risk_checks_policy_id_fkey" FOREIGN KEY ("policy_id") REFERENCES "risk_policies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_intents" ADD CONSTRAINT "order_intents_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_intents" ADD CONSTRAINT "order_intents_risk_check_id_fkey" FOREIGN KEY ("risk_check_id") REFERENCES "risk_checks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_intents" ADD CONSTRAINT "order_intents_position_id_fkey" FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "intent_events" ADD CONSTRAINT "intent_events_intent_id_fkey" FOREIGN KEY ("intent_id") REFERENCES "order_intents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "risk_reservations" ADD CONSTRAINT "risk_reservations_intent_id_fkey" FOREIGN KEY ("intent_id") REFERENCES "order_intents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "positions" ADD CONSTRAINT "positions_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "positions" ADD CONSTRAINT "positions_open_intent_id_fkey" FOREIGN KEY ("open_intent_id") REFERENCES "order_intents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deals" ADD CONSTRAINT "deals_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deals" ADD CONSTRAINT "deals_position_id_fkey" FOREIGN KEY ("position_id") REFERENCES "positions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "simulator_accounts" ADD CONSTRAINT "simulator_accounts_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "broker_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Constraints below are not expressible in schema.prisma.
ALTER TABLE "risk_checks" ADD CONSTRAINT "risk_checks_verdict_check" CHECK (
  ("verdict" = 'APPROVED') = (cardinality("reasons") = 0) AND
  ("verdict" = 'REJECTED' OR ("quantity" > 0 AND "estimated_loss" > 0 AND "estimated_loss" <= "budget")));
ALTER TABLE "risk_reservations" ADD CONSTRAINT "risk_reservations_amount_check" CHECK ("amount" > 0);
ALTER TABLE "order_intents" ADD CONSTRAINT "order_intents_check" CHECK (
  ("operation" = 'OPEN') = ("risk_check_id" IS NOT NULL) AND
  ("operation" = 'OPEN') = ("position_id" IS NULL) AND
  "filled_quantity" >= 0 AND "expires_at" > "created_at");
ALTER TABLE "positions" ADD CONSTRAINT "positions_status_check" CHECK (
  ("status" = 'CLOSED') = ("closed_at" IS NOT NULL) AND
  ("status" = 'CLOSED') = ("quantity" = 0) AND
  ("status" <> 'OPEN_PROTECTED' OR ("sl" IS NOT NULL AND "tp" IS NOT NULL)) AND
  "quantity" >= 0 AND "quantity" <= "opened_quantity");
ALTER TABLE "deals" ADD CONSTRAINT "deals_check" CHECK (
  "quantity" > 0 AND "price" > 0 AND "commission" >= 0);

-- One position and one entry at a time, however many workers there are.
CREATE UNIQUE INDEX "positions_one_open" ON "positions"("account_id") WHERE "status" <> 'CLOSED';
CREATE UNIQUE INDEX "order_intents_one_entry" ON "order_intents"("account_id")
  WHERE "operation" = 'OPEN' AND "state" IN ('APPROVED', 'DISPATCHING', 'ACKNOWLEDGED', 'PARTIAL', 'UNKNOWN');
CREATE UNIQUE INDEX "order_intents_one_per_position" ON "order_intents"("position_id")
  WHERE "position_id" IS NOT NULL AND "state" IN ('APPROVED', 'DISPATCHING', 'ACKNOWLEDGED', 'PARTIAL', 'UNKNOWN');

CREATE TRIGGER "risk_policies_append_only" BEFORE UPDATE OR DELETE ON "risk_policies"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "risk_checks_append_only" BEFORE UPDATE OR DELETE ON "risk_checks"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "intent_events_append_only" BEFORE UPDATE OR DELETE ON "intent_events"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();
CREATE TRIGGER "deals_append_only" BEFORE UPDATE OR DELETE ON "deals"
  FOR EACH ROW EXECUTE FUNCTION "refuse_market_change"();

-- Only simulated accounts may have orders in this phase. An entry also needs an approved check,
-- and entries must be running under the same stop epoch, whatever the application believes.
CREATE FUNCTION "refuse_unsafe_intent"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "broker_accounts" WHERE "id" = NEW."account_id"
                 AND "mode" = 'PAPER' AND "expected_trade_mode" = 'SIMULATED' AND "enabled") THEN
    RAISE EXCEPTION 'orders are only possible on an enabled simulated account';
  END IF;
  IF NEW."state" <> 'APPROVED' THEN
    RAISE EXCEPTION 'an order must start as APPROVED';
  END IF;
  IF NEW."operation" = 'OPEN' AND NOT EXISTS (
    SELECT 1 FROM "risk_checks" r JOIN "control_state" c ON c."account_id" = r."account_id"
    WHERE r."id" = NEW."risk_check_id" AND r."account_id" = NEW."account_id"
      AND r."verdict" = 'APPROVED' AND c."status" = 'RUNNING'
      AND c."stop_epoch" = (NEW."document"->>'stopEpoch')::int
  ) THEN
    RAISE EXCEPTION 'this entry is not authorised';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "order_intents_authorised" BEFORE INSERT ON "order_intents"
  FOR EACH ROW EXECUTE FUNCTION "refuse_unsafe_intent"();

-- Same table as INTENT_TRANSITIONS in the domain package.
CREATE FUNCTION "refuse_intent_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'orders cannot be deleted';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['state', 'external_order_id', 'filled_quantity', 'reasons', 'updated_at'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['state', 'external_order_id', 'filled_quantity', 'reasons', 'updated_at']) THEN
    RAISE EXCEPTION 'an approved order cannot be altered';
  END IF;
  IF NOT (OLD."state"::text || '>' || NEW."state"::text = ANY (ARRAY[
    'APPROVED>EXPIRED', 'APPROVED>DISPATCHING',
    'DISPATCHING>ACKNOWLEDGED', 'DISPATCHING>PARTIAL', 'DISPATCHING>FILLED',
    'DISPATCHING>UNKNOWN', 'DISPATCHING>REJECTED',
    'ACKNOWLEDGED>PARTIAL', 'ACKNOWLEDGED>FILLED', 'ACKNOWLEDGED>CANCELLED',
    'PARTIAL>FILLED', 'PARTIAL>CANCELLED',
    'UNKNOWN>ACKNOWLEDGED', 'UNKNOWN>PARTIAL', 'UNKNOWN>FILLED', 'UNKNOWN>REJECTED',
    'UNKNOWN>CANCELLED'])) THEN
    RAISE EXCEPTION 'an order cannot move from % to %', OLD."state", NEW."state";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "order_intents_transitions" BEFORE UPDATE OR DELETE ON "order_intents"
  FOR EACH ROW EXECUTE FUNCTION "refuse_intent_change"();
