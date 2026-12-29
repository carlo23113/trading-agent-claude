-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('OWNER', 'VIEWER', 'REVIEWER');

-- CreateEnum
CREATE TYPE "TradingMode" AS ENUM ('BACKTEST', 'PAPER', 'DEMO');

-- CreateEnum
CREATE TYPE "BrokerTradeMode" AS ENUM ('SIMULATED', 'DEMO');

-- CreateEnum
CREATE TYPE "RunState" AS ENUM ('PAUSED', 'RUNNING', 'HALTED');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role" "Role" NOT NULL DEFAULT 'VIEWER',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabled_at" TIMESTAMPTZ(6),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "broker_accounts" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "mode" "TradingMode" NOT NULL,
    "broker_server" TEXT NOT NULL,
    "account_identifier" TEXT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "expected_trade_mode" "BrokerTradeMode" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "credential_ref" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "broker_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "control_state" (
    "account_id" UUID NOT NULL,
    "mode" "TradingMode" NOT NULL,
    "status" "RunState" NOT NULL DEFAULT 'PAUSED',
    "stop_epoch" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "control_state_pkey" PRIMARY KEY ("account_id")
);

-- CreateTable
CREATE TABLE "audit_events" (
    "id" UUID NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_id" TEXT,
    "account_id" UUID,
    "event_type" TEXT NOT NULL,
    "entity_id" TEXT,
    "correlation_id" TEXT,
    "details" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");

-- CreateIndex
CREATE INDEX "sessions_user_id_idx" ON "sessions"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "broker_accounts_broker_server_account_identifier_key" ON "broker_accounts"("broker_server", "account_identifier");

-- CreateIndex
CREATE UNIQUE INDEX "broker_accounts_id_mode_key" ON "broker_accounts"("id", "mode");

-- CreateIndex
CREATE UNIQUE INDEX "control_state_account_id_mode_key" ON "control_state"("account_id", "mode");

-- CreateIndex
CREATE INDEX "audit_events_account_id_created_at_idx" ON "audit_events"("account_id", "created_at");

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "broker_accounts" ADD CONSTRAINT "broker_accounts_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "control_state" ADD CONSTRAINT "control_state_account_id_mode_fkey" FOREIGN KEY ("account_id", "mode") REFERENCES "broker_accounts"("id", "mode") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Constraints below are not expressible in schema.prisma.

-- A demo identity may only be used in DEMO; every other mode must be simulated.
ALTER TABLE "broker_accounts" ADD CONSTRAINT "broker_accounts_mode_identity_check"
  CHECK (("mode" = 'DEMO') = ("expected_trade_mode" = 'DEMO'));
ALTER TABLE "broker_accounts" ADD CONSTRAINT "broker_accounts_currency_check"
  CHECK ("currency" ~ '^[A-Z]{3}$');
ALTER TABLE "control_state" ADD CONSTRAINT "control_state_stop_epoch_check"
  CHECK ("stop_epoch" >= 0);
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_expiry_check" CHECK ("expires_at" > "created_at");
ALTER TABLE "users" ADD CONSTRAINT "users_email_lowercase_check" CHECK ("email" = lower("email"));

-- Append-only for ordinary statements. A database owner can still disable the trigger, so this
-- prevents mistakes and application bugs; it is not tamper-proofing.
CREATE FUNCTION "refuse_audit_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$;
CREATE TRIGGER "audit_events_append_only" BEFORE UPDATE OR DELETE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION "refuse_audit_change"();
