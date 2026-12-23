-- Footwear: a department of its own, listed after Clothing. Not a Clothing
-- section, because Clothing's size guide and return note don't fit shoes.
-- Idempotent like the frozen taxonomy: an existing slug is kept.
-- Named 9_y_… so it sorts after the other migrations (string order).

UPDATE "product_categories" SET "position" = "position" + 1
WHERE "parent_id" IS NULL AND "position" >= 1
  AND NOT EXISTS (SELECT 1 FROM "product_categories" WHERE "slug" = 'footwear');

INSERT INTO "product_categories" ("id", "created_at", "updated_at", "deleted", "name", "slug", "description", "position", "code")
VALUES (gen_random_uuid(), now(), now(), false, 'Footwear', 'footwear', NULL, 1, 'FW')
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "product_categories" ("id", "created_at", "updated_at", "deleted", "name", "slug", "description", "parent_id", "position", "code")
SELECT gen_random_uuid(), now(), now(), false, v.name, v.slug, NULL, d."id", v.position, v.code
FROM (VALUES
    ('Women',  'footwear-women',  0, 'WMN'),
    ('Men',    'footwear-men',    1, 'MEN'),
    ('Unisex', 'footwear-unisex', 2, 'UNI')
) AS v(name, slug, position, code)
JOIN "product_categories" d ON d."slug" = 'footwear' AND d."parent_id" IS NULL
ON CONFLICT ("slug") DO NOTHING;
