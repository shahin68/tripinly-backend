-- A deleted comment stays as a grey line so its replies and notifications keep their place (Shahin, 2026-12-01).
-- Its text, likes and mentions go; a deleted account's grey lines lose their writer.
CREATE TYPE "CommentDeletion" AS ENUM ('deleted', 'removed');

ALTER TABLE "comments" ADD COLUMN "deletion" "CommentDeletion";
ALTER TABLE "comments" ALTER COLUMN "authorId" DROP NOT NULL;
