-- CJdropshipping supplier: stocked goods, so unlike print-on-demand its links
-- carry live stock/price sync state and its orders carry payment and tracking.
-- Additive only. Named 9_x_… so it sorts after the tables it alters (Prisma
-- applies migrations in string order).

-- Sealed access/refresh tokens an adapter obtained with the integration's key.
ALTER TABLE "integrations" ADD COLUMN "session" TEXT;

ALTER TABLE "vendor_product_links"
    ADD COLUMN "sync_state" JSONB,
    ADD COLUMN "synced_at" TIMESTAMPTZ(6),
    ADD COLUMN "sync_error" VARCHAR(1000);

ALTER TABLE "vendor_orders"
    ADD COLUMN "vendor_data" JSONB,
    ADD COLUMN "synced_at" TIMESTAMPTZ(6),
    -- CJ shipping methods are carrier names, up to 50 characters.
    ALTER COLUMN "ship_method" TYPE VARCHAR(100);

-- A CJ product is linked once, and an order has one live CJ submission per
-- mode, whatever the application does (double clicks, two instances).
CREATE UNIQUE INDEX "uniq_vendor_product_links_cj"
    ON "vendor_product_links" ("vendor_product_id")
    WHERE "vendor" = 'CJ_DROPSHIPPING';
CREATE UNIQUE INDEX "uniq_vendor_orders_cj_live"
    ON "vendor_orders" ("order_id", "test_mode")
    WHERE "vendor" = 'CJ_DROPSHIPPING' AND "status" NOT IN ('FAILED', 'CANCELLED', 'TRASH');
CREATE INDEX "idx_vendor_orders_vendor_order_id" ON "vendor_orders" ("vendor", "vendor_order_id");
