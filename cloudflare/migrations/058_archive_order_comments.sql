-- Stage three. Use a separate daily D1 allocation after 057.
-- Keep the original indexes until all readers and maintenance jobs switch.
SELECT 1 FROM posts INDEXED BY idx_posts_order_upvotes WHERE status = 'active' LIMIT 0;

CREATE INDEX idx_posts_order_comments
  ON posts (archive_slot, comments DESC, order_s DESC, order_id DESC)
  WHERE status = 'active';
