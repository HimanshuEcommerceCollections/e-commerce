-- Clothing › Unisex: a third section beside Women and Men (print-on-demand
-- tees and hoodies fit no single gender). Named 9_w_… so it sorts after the
-- other migrations: Prisma applies them in string order.

INSERT INTO "product_categories" ("id", "created_at", "updated_at", "deleted", "name", "slug", "description", "parent_id", "position", "code")
SELECT gen_random_uuid(), now(), now(), false, 'Unisex', 'clothing-unisex', NULL, d."id", 2, 'UNI'
FROM "product_categories" d
WHERE d."slug" = 'clothing' AND d."parent_id" IS NULL
ON CONFLICT ("slug") DO NOTHING;
