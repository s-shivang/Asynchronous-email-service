ALTER TABLE email_bulk_recipients DROP CONSTRAINT IF EXISTS fk_email_bulk_recipients_chunk;

DROP TABLE IF EXISTS email_bulk_chunks;
DROP TABLE IF EXISTS email_bulk_recipients;
DROP TABLE IF EXISTS email_bulk_jobs;
