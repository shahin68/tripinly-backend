-- Schools and public offices from OpenStreetMap (Shahin 2026-11-30), so map search pins places like AMS offices and
-- TGM; the next import run brings them in.
ALTER TYPE "PlaceCategory" ADD VALUE IF NOT EXISTS 'education';
ALTER TYPE "PlaceCategory" ADD VALUE IF NOT EXISTS 'public_office';
