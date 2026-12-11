CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  password_hash text NOT NULL CHECK (length(password_hash) > 0),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now()
);

CREATE TABLE moderation_jobs (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  correlation_id uuid NOT NULL,
  submitted_text text NOT NULL CHECK (length(submitted_text) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','COMPLETED','FAILED')),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  updated_at timestamptz(3) NOT NULL DEFAULT now(),
  completed_at timestamptz(3),
  failure_code text CHECK (failure_code IN (
    'TEXT_TOO_LONG', 'INFERENCE_REJECTED', 'INFERENCE_RETRIES_EXHAUSTED'
  )),
  failure_attempt smallint CHECK (failure_attempt BETWEEN 1 AND 4),
  CHECK (
    (status = 'PENDING' AND completed_at IS NULL AND failure_code IS NULL AND failure_attempt IS NULL)
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL AND failure_code IS NULL AND failure_attempt IS NULL)
    OR (status = 'FAILED' AND completed_at IS NOT NULL AND failure_code IS NOT NULL AND failure_attempt IS NOT NULL)
  )
);

CREATE INDEX moderation_jobs_history ON moderation_jobs (user_id, created_at DESC, id DESC);
CREATE INDEX moderation_jobs_status_history ON moderation_jobs (user_id, status, created_at DESC, id DESC);

CREATE TABLE moderation_results (
  job_id uuid PRIMARY KEY REFERENCES moderation_jobs(id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (decision IN ('ALLOW', 'REVIEW', 'BLOCK')),
  categories jsonb NOT NULL CHECK (jsonb_typeof(categories) = 'array' AND jsonb_array_length(categories) = 6),
  model_name varchar(128) NOT NULL,
  model_revision varchar(64) NOT NULL,
  policy_version varchar(64) NOT NULL,
  processing_time_ms integer NOT NULL CHECK (processing_time_ms >= 0),
  attempt smallint NOT NULL CHECK (attempt BETWEEN 1 AND 4),
  created_at timestamptz(3) NOT NULL DEFAULT now()
);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  event_type text NOT NULL CHECK (event_type = 'ModerationRequested'),
  job_id uuid NOT NULL REFERENCES moderation_jobs(id) ON DELETE CASCADE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  published_at timestamptz(3),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz(3) NOT NULL DEFAULT now(),
  exhausted_at timestamptz(3),
  last_error text CHECK (last_error IN ('PUBLISH_FAILED', 'INVALID_OUTBOX_EVENT')),
  UNIQUE (job_id, event_type),
  CHECK (published_at IS NULL OR (exhausted_at IS NULL AND last_error IS NULL))
);

CREATE INDEX outbox_events_due ON outbox_events (next_attempt_at, created_at, id)
  WHERE published_at IS NULL AND exhausted_at IS NULL;
