-- Print-on-demand personalization: shoppers upload their own artwork for a
-- vendor (Gooten) product, see a preview, and the print file follows the cart
-- line and the order line to the vendor.

-- AlterTable
ALTER TABLE "vendor_product_links"
    ADD COLUMN "customizable" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "print_spec" JSONB;

-- CreateTable
CREATE TABLE "pod_designs" (
    "id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "parent_product_id" UUID NOT NULL,
    "user_id" UUID,
    "print_file_url" VARCHAR(2048) NOT NULL,
    "print_width" INTEGER NOT NULL,
    "print_height" INTEGER NOT NULL,
    "preview_url" VARCHAR(2048) NOT NULL,
    "placement" JSONB NOT NULL DEFAULT '{}',
    "vendor_preview_url" VARCHAR(2048),
    "vendor_sku" VARCHAR(200),

    CONSTRAINT "pod_designs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_pod_designs_parent" ON "pod_designs"("parent_product_id");
CREATE INDEX "idx_pod_designs_created" ON "pod_designs"("created_at");

-- AlterTable: a personalized cart line / order line carries its design.
ALTER TABLE "cart_items" ADD COLUMN "design_id" UUID;
ALTER TABLE "order_items" ADD COLUMN "design_id" UUID;

-- One live cart line per (cart, product, design): the same shirt with two
-- different designs is two lines.
DROP INDEX IF EXISTS uniq_cart_items_cart_product_live;
CREATE UNIQUE INDEX uniq_cart_items_cart_product_live
    ON cart_items (cart_id, product_id, COALESCE(design_id, '00000000-0000-0000-0000-000000000000'::uuid))
    WHERE deleted = false;
