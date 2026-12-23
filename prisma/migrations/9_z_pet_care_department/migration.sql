-- Pet Care: a department of its own, listed last. Idempotent like the frozen
-- taxonomy: an existing slug is kept. Named 9_z_… so it sorts after the other
-- migrations (string order).

INSERT INTO "product_categories" ("id", "created_at", "updated_at", "deleted", "name", "slug", "description", "position", "code")
SELECT gen_random_uuid(), now(), now(), false, 'Pet Care', 'pet-care', NULL, COALESCE(max("position"), -1) + 1, 'PC'
FROM "product_categories" WHERE "parent_id" IS NULL
ON CONFLICT ("slug") DO NOTHING;

INSERT INTO "product_categories" ("id", "created_at", "updated_at", "deleted", "name", "slug", "description", "parent_id", "position", "code")
SELECT gen_random_uuid(), now(), now(), false, v.name, v.slug, NULL, d."id", v.position, v.code
FROM (VALUES
    ('Dogs',       'pet-care-dogs',  0, 'DOG'),
    ('Cats',       'pet-care-cats',  1, 'CAT'),
    ('Other pets', 'pet-care-other', 2, 'OTH')
) AS v(name, slug, position, code)
JOIN "product_categories" d ON d."slug" = 'pet-care' AND d."parent_id" IS NULL
ON CONFLICT ("slug") DO NOTHING;
