CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS imports (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    current_sha TEXT NOT NULL,
    subject TEXT NOT NULL,
    sample INTEGER NOT NULL CHECK (sample IN (0, 1)),
    status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'review', 'published', 'duplicate', 'failed')),
    scan_count INTEGER NOT NULL DEFAULT 1,
    engine TEXT NOT NULL DEFAULT '',
    raw_text TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    job_token TEXT,
    job_started REAL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_files (
    sha TEXT PRIMARY KEY,
    import_id TEXT NOT NULL REFERENCES imports(id),
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    content BLOB NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS source_files_import ON source_files(import_id);

CREATE TABLE IF NOT EXISTS materials (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    sample INTEGER NOT NULL CHECK (sample IN (0, 1)),
    subject TEXT NOT NULL,
    type TEXT NOT NULL,
    front_json TEXT NOT NULL,
    material_id TEXT REFERENCES materials(id),
    answer_json TEXT NOT NULL,
    review_json TEXT NOT NULL,
    review_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('review', 'published', 'duplicate')),
    origin TEXT NOT NULL,
    question_id TEXT REFERENCES questions(id),
    version INTEGER NOT NULL DEFAULT 1,
    data_json TEXT NOT NULL,
    initial_front_json TEXT NOT NULL,
    proposal_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS draft_sources (
    draft_id TEXT NOT NULL REFERENCES drafts(id),
    import_id TEXT NOT NULL REFERENCES imports(id),
    position INTEGER NOT NULL,
    PRIMARY KEY (draft_id, import_id)
);
CREATE INDEX IF NOT EXISTS draft_sources_import ON draft_sources(import_id);

CREATE TABLE IF NOT EXISTS figures (
    id TEXT PRIMARY KEY,
    source_sha TEXT NOT NULL REFERENCES source_files(sha),
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    content BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS question_figures (
    question_id TEXT NOT NULL REFERENCES questions(id),
    figure_id TEXT NOT NULL REFERENCES figures(id),
    PRIMARY KEY (question_id, figure_id)
);

CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY,
    question_id TEXT NOT NULL REFERENCES questions(id),
    selected_id TEXT NOT NULL,
    correct_id TEXT NOT NULL,
    is_correct INTEGER NOT NULL CHECK (is_correct IN (0, 1)),
    elapsed_ms INTEGER NOT NULL CHECK (elapsed_ms >= 0),
    tags_json TEXT NOT NULL DEFAULT '[]',
    submitted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attempts_question ON attempts(question_id, submitted_at DESC);

-- One durable job per card. A refresh keeps the last successful result until
-- its replacement is validated. AI output never enters personal review_json.
CREATE TABLE IF NOT EXISTS ai_reviews (
    question_id TEXT PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed')),
    token TEXT,
    started REAL,
    model TEXT NOT NULL DEFAULT '',
    result_json TEXT,
    error TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);
