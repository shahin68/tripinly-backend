-- An OSM tag with two files ("File:A.jpg|File:B.jpg") was kept as one title, and one such title made Commons refuse
-- its whole batch. No Commons title holds a "|", so these rows never had a file: they go, and their places sync again.
UPDATE places SET "imagesSyncedHash" = NULL
WHERE id IN (SELECT "placeId" FROM place_images WHERE "commonsTitle" LIKE '%|%');

DELETE FROM place_images WHERE "commonsTitle" LIKE '%|%';
