-- Members hear when the owner makes their trip public (Shahin, 2026-12-03).
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'trip_made_public';
