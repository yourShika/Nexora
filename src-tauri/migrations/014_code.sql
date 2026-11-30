-- Geprüfter Code in Team-Notizbüchern (siehe src/codecheck.js), je Seite und nur auf diesem PC.
-- Verschwindet mit der Seite, zum Beispiel wenn der Zugriff entzogen wird
CREATE TABLE code_ok (
  node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  data    TEXT NOT NULL
);
