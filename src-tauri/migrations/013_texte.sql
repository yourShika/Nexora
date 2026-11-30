-- Gemeinsame Texte der Team-Notizbücher (Yjs, siehe src/teamtext.js), alles in Base64.
-- state gehört immer genau zu body. Ist nodes.body anders, hat etwas außerhalb des gemeinsamen Textes geschrieben (z. B. MCP),
-- und der Unterschied wird als eigene Änderung übernommen. Darum müssen beide in einem Schritt wechseln: das machen die Trigger
CREATE TABLE team_texts (
  notebook_id TEXT NOT NULL,
  node_id     TEXT NOT NULL,
  seed        TEXT NOT NULL,              -- Prüfwert des Ausgangsstands
  state       TEXT NOT NULL,
  server      TEXT NOT NULL DEFAULT '',   -- was der Server sicher hat (Yjs-Stand), höchstens zu alt
  seq         INTEGER NOT NULL DEFAULT 0, -- Nummer auf dem Server
  body        TEXT NOT NULL,
  plain       TEXT,
  dirty       INTEGER NOT NULL DEFAULT 0, -- enthält vielleicht Eigenes, das der Server noch nicht hat
  token       TEXT NOT NULL,              -- wechselt bei jedem Schreiben, damit sich Fenster und Abgleich nicht überschreiben
  PRIMARY KEY (notebook_id, node_id)
);

CREATE TRIGGER team_texts_new AFTER INSERT ON team_texts BEGIN
  UPDATE nodes SET body = new.body, plain = new.plain, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.node_id AND body <> new.body;
END;

CREATE TRIGGER team_texts_save AFTER UPDATE OF body ON team_texts BEGIN
  UPDATE nodes SET body = new.body, plain = new.plain, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = new.node_id AND body <> new.body;
END;
