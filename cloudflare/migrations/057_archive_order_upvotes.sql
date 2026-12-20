-- Stage two. Use a separate daily D1 allocation after 056.
SELECT 1 FROM posts INDEXED BY idx_posts_order_created_at WHERE status = 'active' LIMIT 0;

CREATE INDEX idx_posts_order_upvotes
  ON posts (archive_slot, upvotes DESC, order_s DESC, order_id DESC)
  WHERE status = 'active';
