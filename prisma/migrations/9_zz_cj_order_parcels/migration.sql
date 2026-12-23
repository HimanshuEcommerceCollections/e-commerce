-- CJ ships an order from one warehouse. A customer order whose items lie in
-- several becomes several CJ orders ("parcels"), each sent at most once.
-- Named 9_zz_… so it sorts after 9_x_cj_dropshipping (string order).

ALTER TABLE "vendor_orders" ADD COLUMN "parcel" INTEGER NOT NULL DEFAULT 1;

DROP INDEX "uniq_vendor_orders_cj_live";
CREATE UNIQUE INDEX "uniq_vendor_orders_cj_live"
    ON "vendor_orders" ("order_id", "test_mode", "parcel")
    WHERE "vendor" = 'CJ_DROPSHIPPING' AND "status" NOT IN ('FAILED', 'CANCELLED', 'TRASH');
