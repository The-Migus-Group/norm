CREATE TABLE email_outbox (
  id TEXT NOT NULL PRIMARY KEY,
  issuer TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (
    kind IN (
      'contact',
      'membership_application_pending',
      'membership_application_decision'
    )
  ),
  dedupeKey TEXT NOT NULL,
  payloadJson TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'sending', 'handed_off', 'failed')),
  attemptCount INTEGER NOT NULL DEFAULT 0 CHECK (attemptCount >= 0),
  nextAttemptAt INTEGER NOT NULL,
  leaseUntil INTEGER,
  lastError TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  UNIQUE (issuer, dedupeKey)
);

CREATE INDEX email_outbox_due_idx
  ON email_outbox(state, nextAttemptAt, createdAt);

CREATE INDEX email_outbox_retention_idx
  ON email_outbox(state, updatedAt);
