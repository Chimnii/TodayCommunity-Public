-- After deploying and verifying readers and draining all pre-switch jobs.
-- Execute in one batch. Each query must be plannable with its active index.
SELECT order_s, order_id FROM posts INDEXED BY idx_posts_order_created_at
  WHERE status = 'active' LIMIT 0;
SELECT upvotes, order_s, order_id FROM posts INDEXED BY idx_posts_order_upvotes
  WHERE status = 'active' LIMIT 0;
SELECT comments, order_s, order_id FROM posts INDEXED BY idx_posts_order_comments
  WHERE status = 'active' LIMIT 0;

DROP INDEX idx_posts_archive_created_at;
DROP INDEX idx_posts_archive_upvotes;
DROP INDEX idx_posts_archive_comments;
