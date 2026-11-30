-- Team-Notizbücher: zuletzt abgeglichener Stand je Eintrag. Der Unterschied zu nodes ist das, was noch
-- übertragen werden muss (auch offline, egal welcher Teil von Nexora geschrieben hat). Er liegt in derselben
-- Datenbank wie die Notizen, damit beides auch nach dem Zurückspielen einer Sicherung zusammenpasst.
CREATE TABLE team_notebooks (
  id        TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,              -- nur mit diesem Server und Konto abgleichen
  user_id   TEXT NOT NULL,
  title     TEXT NOT NULL DEFAULT '',
  owner     TEXT NOT NULL DEFAULT '',
  is_owner  INTEGER NOT NULL DEFAULT 0,
  level     TEXT NOT NULL,              -- read | edit | manage
  cursor    TEXT NOT NULL DEFAULT '0',
  problem   TEXT,                       -- warum der Abgleich ruht, sonst NULL
  synced_at TEXT
);

CREATE TABLE team_nodes (
  notebook_id TEXT NOT NULL,
  id          TEXT NOT NULL,
  gone        INTEGER NOT NULL DEFAULT 0, -- auf dem Server entfernt, hier höchstens noch im Papierkorb
  body_rev    INTEGER NOT NULL DEFAULT 0,
  parent_id   TEXT,
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  icon        TEXT,
  color       TEXT,
  cover       TEXT,
  locked      INTEGER NOT NULL DEFAULT 0,
  template    INTEGER NOT NULL DEFAULT 0,
  body        TEXT NOT NULL DEFAULT '',
  props       TEXT,
  config      TEXT,
  sort        REAL NOT NULL DEFAULT 0,
  deleted_at  TEXT,
  created_at  TEXT,
  PRIMARY KEY (notebook_id, id)
);
CREATE INDEX team_nodes_id ON team_nodes(id);

CREATE TABLE team_activity (
  notebook_id TEXT NOT NULL,
  id          TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  text        TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  author      TEXT,
  PRIMARY KEY (notebook_id, id)
);
CREATE INDEX team_activity_entry ON team_activity(node_id, created_at);

-- remote: Fassung auf dem Server, base: Fassung, mit der die lokale Datei zuletzt übereinstimmte (SHA-256)
CREATE TABLE team_files (
  notebook_id TEXT NOT NULL,
  path        TEXT NOT NULL,
  remote      TEXT,
  base        TEXT,
  size        INTEGER,
  mtime       INTEGER,
  PRIMARY KEY (notebook_id, path)
);

-- Name bei Einträgen anderer; NULL = von diesem PC
ALTER TABLE activity ADD COLUMN author TEXT;
