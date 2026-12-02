// Nexora als MCP-Server für KI-Programme auf diesem PC: `nexora.exe --mcp`, JSON-RPC zeilenweise über stdin und stdout.
// Das Programm startet ihn selbst, ein offener Port entsteht nicht. Er braucht kein Fenster und kein offenes Nexora, sondern
// liest die Datenbank direkt. Die Rechte stehen in der Einstellung `mcp` und werden bei jedem Aufruf neu gelesen, von Haus aus
// ist alles aus. Passwort-artige Stellen werden maskiert, Tresor-Inhalte stehen ohnehin nicht in der Datenbank.
use regex::Regex;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Map, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

const MODERN: &str = "2026-07-28";
const LEGACY: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY: usize = 100_000; // so viel Text geht auf einmal an das KI-Programm
const MAX_INPUT: usize = 1_000_000;
const MASK: &str = "••••••";

#[derive(Default, Clone, Copy, Debug, PartialEq)]
struct Rights {
    enabled: bool,
    read: bool,
    create: bool,
    edit: bool,
    setup: bool, // Felder, Auswahlwerte und Listen einrichten
    privat: bool,
}

pub struct Server {
    db: PathBuf,
    version: String,
    legacy: bool, // alter Client: Sitzung per initialize, gilt für diesen Prozess
}

// Läuft, bis das KI-Programm stdin schließt
pub fn serve(identifier: &str) {
    let dir = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_default().join(identifier);
    let mut server = Server { db: dir.join("nexora.db"), version: env!("CARGO_PKG_VERSION").into(), legacy: false };
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        if let Some(answer) = server.handle(&line) {
            if writeln!(stdout, "{answer}").and_then(|_| stdout.flush()).is_err() {
                break;
            }
        }
    }
}

fn open(path: &Path, write: bool) -> Result<Connection, String> {
    if !path.exists() {
        return Err("Die Nexora-Datenbank wurde nicht gefunden".into());
    }
    let flags = if write { OpenFlags::SQLITE_OPEN_READ_WRITE } else { OpenFlags::SQLITE_OPEN_READ_ONLY };
    let db = Connection::open_with_flags(path, flags).map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
    Ok(db)
}

fn rights(db: &Connection) -> Rights {
    let saved: Option<String> = db.query_row("SELECT value FROM settings WHERE key = 'mcp'", [], |r| r.get(0)).optional().ok().flatten();
    let v: Value = saved.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
    let on = |k: &str| v[k].as_bool().unwrap_or(false);
    Rights { enabled: on("enabled"), read: on("read"), create: on("create"), edit: on("edit"), setup: on("setup"), privat: on("privat") }
}

impl Server {
    fn current_rights(&self) -> Rights {
        open(&self.db, false).map(|db| rights(&db)).unwrap_or_default()
    }

    fn server_meta(&self) -> Value {
        json!({ "io.modelcontextprotocol/serverInfo": { "name": "nexora", "title": "Nexora", "version": self.version } })
    }

    fn instructions(&self) -> String {
        if self.current_rights().enabled {
            "Notizen, Seiten und Listen aus Nexora. Seiten sind Markdown. Mit search_notes suchen, mit read_page lesen, Listenpunkte mit list_items. Je nach Freigabe: Felder einer Liste mit update_fields einrichten, fehlende Auswahlwerte mit new_values beim Setzen anlegen, mit move verschieben. Löschen geht nicht.".into()
        } else {
            "Der Zugriff ist in Nexora ausgeschaltet. Bitte den Nutzer, ihn unter Einstellungen → KI freizugeben.".into()
        }
    }

    // Eine Zeile vom Client; None bei Benachrichtigungen, die keine Antwort bekommen
    pub fn handle(&mut self, line: &str) -> Option<Value> {
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(_) => return Some(error(Value::Null, -32700, "Keine gültige JSON-Nachricht", None)),
        };
        if !msg.is_object() {
            return Some(error(Value::Null, -32600, "Erwartet wird eine einzelne Nachricht", None));
        }
        let method = msg["method"].as_str().unwrap_or_default().to_string();
        let Some(id) = msg.get("id").cloned() else { return None }; // Benachrichtigung (initialized, cancelled)
        if method.is_empty() {
            return None; // Antwort des Clients: gibt es hier nicht, wir stellen keine Fragen
        }
        let params = &msg["params"];
        if method == "initialize" {
            self.legacy = true;
            let wanted = params["protocolVersion"].as_str().unwrap_or_default();
            let version = LEGACY.iter().find(|v| **v == wanted).unwrap_or(&LEGACY[0]);
            let result = json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "nexora", "title": "Nexora", "version": self.version },
                "instructions": self.instructions(),
            });
            return Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
        }
        // Neue Clients nennen Version und Fähigkeiten in jeder Anfrage, alte haben sich mit initialize angemeldet
        let meta = &params["_meta"];
        match meta["io.modelcontextprotocol/protocolVersion"].as_str() {
            Some(v) if v == MODERN => {
                if !meta["io.modelcontextprotocol/clientCapabilities"].is_object() {
                    return Some(error(id, -32602, "In _meta fehlt clientCapabilities", None));
                }
            }
            Some(v) => {
                let supported: Vec<&str> = std::iter::once(MODERN).chain(LEGACY).collect();
                return Some(error(id, -32022, "Unsupported protocol version", Some(json!({ "supported": supported, "requested": v }))));
            }
            None if self.legacy || method == "ping" => {}
            None => return Some(error(id, -32602, "In _meta fehlt protocolVersion", None)),
        }
        let result = match method.as_str() {
            "ping" => json!({}),
            "server/discover" => {
                let supported: Vec<&str> = std::iter::once(MODERN).chain(LEGACY).collect();
                json!({ "supportedVersions": supported, "capabilities": { "tools": {} }, "instructions": self.instructions(), "ttlMs": 0, "cacheScope": "private" })
            }
            "tools/list" => json!({ "tools": tool_list(self.current_rights()), "ttlMs": 0, "cacheScope": "private" }),
            "tools/call" => {
                let name = params["name"].as_str().unwrap_or_default();
                if !ALL_TOOLS.contains(&name) {
                    return Some(error(id, -32602, &format!("Unbekanntes Werkzeug: {name}"), None));
                }
                let empty = json!({});
                let args = if params["arguments"].is_object() { &params["arguments"] } else { &empty };
                match call_tool(&self.db, name, args) {
                    Ok(v) => json!({ "content": [{ "type": "text", "text": serde_json::to_string_pretty(&v).unwrap_or_default() }], "isError": false }),
                    Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
                }
            }
            _ => return Some(error(id, -32601, &format!("Unbekannte Methode: {method}"), None)),
        };
        let mut result = result;
        result["resultType"] = json!("complete");
        result["_meta"] = self.server_meta();
        Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
    }
}

fn error(id: Value, code: i64, message: &str, data: Option<Value>) -> Value {
    let mut e = json!({ "code": code, "message": message });
    if let Some(d) = data {
        e["data"] = d;
    }
    if id.is_null() {
        json!({ "jsonrpc": "2.0", "error": e })
    } else {
        json!({ "jsonrpc": "2.0", "id": id, "error": e })
    }
}

const ALL_TOOLS: [&str; 13] = [
    "search_notes", "list_children", "read_page", "list_items", "create_page", "create_section", "create_item", "create_list", "update_page", "update_item",
    "update_fields", "move", "add_comment",
];
// Gleiche Vorlage wie in der App (fields.js)
const LOP_FIELDS: &str = include_str!("../../src/lop-felder.json");
const FIELD_TYPES: [&str; 11] = ["text", "number", "select", "multi", "date", "person", "checkbox", "link", "status", "nr", "repeat"];

fn tool(name: &str, title: &str, description: &str, props: Value, required: &[&str], read_only: bool, destructive: bool) -> Value {
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": { "type": "object", "properties": props, "required": required, "additionalProperties": false },
        "annotations": { "title": title, "readOnlyHint": read_only, "destructiveHint": destructive, "idempotentHint": read_only, "openWorldHint": false },
    })
}

fn tool_list(r: Rights) -> Vec<Value> {
    let mut list = Vec::new();
    if !r.enabled {
        return list;
    }
    if r.read {
        list.push(tool("search_notes", "Notizen durchsuchen", "Volltextsuche über Titel, Text und Felder aller freigegebenen Seiten und Listenpunkte. Jedes Wort braucht mindestens 3 Zeichen, alle Wörter müssen vorkommen. Liefert ID, Titel, Pfad und einen Textausschnitt.", json!({
            "query": { "type": "string", "description": "Suchbegriffe" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Höchstzahl Treffer, Standard 20" },
        }), &["query"], true, false));
        list.push(tool("list_children", "Struktur ansehen", "Listet, was in einem Notizbuch, Abschnitt oder einer Seite liegt. Ohne parent_id die Notizbücher. Listenpunkte stehen nicht hier, dafür gibt es list_items.", json!({
            "parent_id": { "type": "string", "description": "ID des übergeordneten Eintrags; weglassen für die Notizbücher" },
        }), &[], true, false));
        list.push(tool("read_page", "Seite lesen", "Liest eine Seite oder einen Listenpunkt als Markdown, bei Punkten mit Feldern und Kommentaren, bei Listen mit der Felddefinition. Passwort-artige Stellen sind maskiert.", json!({
            "id": { "type": "string", "description": "ID aus search_notes, list_children oder list_items" },
        }), &["id"], true, false));
        list.push(tool("list_items", "Listenpunkte lesen", "Punkte einer Liste mit ihren Feldern, in der Reihenfolge der Liste. Erledigte nur auf Wunsch.", json!({
            "list_id": { "type": "string", "description": "ID der Liste" },
            "include_done": { "type": "boolean", "description": "Auch erledigte und verworfene Punkte" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Höchstzahl, Standard 100" },
        }), &["list_id"], true, false));
    }
    if r.create {
        list.push(tool("create_page", "Seite anlegen", "Legt eine neue Seite in einem Notizbuch, Abschnitt oder unter einer Seite an. Vorhandenes bleibt unberührt.", json!({
            "parent_id": { "type": "string", "description": "ID von Notizbuch, Abschnitt oder Seite" },
            "title": { "type": "string" },
            "body": { "type": "string", "description": "Inhalt als Markdown" },
        }), &["parent_id", "title"], false, false));
        list.push(tool("create_section", "Abschnitt anlegen", "Legt einen neuen Abschnitt in einem Notizbuch oder Abschnitt an.", json!({
            "parent_id": { "type": "string", "description": "ID von Notizbuch oder Abschnitt" },
            "title": { "type": "string" },
        }), &["parent_id", "title"], false, false));
        list.push(tool("create_item", "Listenpunkt anlegen", "Legt einen neuen Punkt in einer Liste an. Felder nach Name oder ID, Auswahlwerte nach ihrem Namen, Datum als JJJJ-MM-TT; read_page auf die Liste zeigt die Felder.", json!({
            "list_id": { "type": "string" },
            "title": { "type": "string" },
            "body": { "type": "string", "description": "Text des Punkts als Markdown" },
            "fields": { "type": "object", "description": "z. B. {\"Priorität\": \"Hoch\", \"Fällig\": \"2026-12-24\"}" },
            "new_values": { "type": "boolean", "description": "Fehlende Auswahlwerte (Status, Auswahl, Mehrfachauswahl) gleich anlegen. Braucht das Recht Listen einrichten" },
        }), &["list_id", "title"], false, false));
    }
    if r.edit {
        list.push(tool("update_page", "Seite ändern", "Ändert Titel oder Inhalt einer Seite. body ersetzt den ganzen Text, append hängt unten an. Gesperrte Seiten und Seiten mit Zeichnungen gehen nicht. Alte Fassungen bleiben im Verlauf der Seite.", json!({
            "id": { "type": "string" },
            "title": { "type": "string" },
            "body": { "type": "string", "description": "Neuer ganzer Inhalt als Markdown" },
            "append": { "type": "string", "description": "Text, der unten angehängt wird" },
        }), &["id"], false, true));
        list.push(tool("update_item", "Listenpunkt ändern", "Ändert Titel, Text oder Felder eines Listenpunkts. Felder wie bei create_item, null leert ein Feld.", json!({
            "id": { "type": "string" },
            "title": { "type": "string" },
            "body": { "type": "string" },
            "append": { "type": "string" },
            "fields": { "type": "object" },
            "new_values": { "type": "boolean", "description": "Fehlende Auswahlwerte gleich anlegen, wie bei create_item" },
        }), &["id"], false, true));
        list.push(tool("move", "Verschieben", "Verschiebt eine Seite, eine Liste oder einen Abschnitt in ein Notizbuch, einen Abschnitt oder unter eine Seite, einen Listenpunkt in eine andere Liste. Dort bekommt er eine neue Nummer. Zwischen Team-Notizbüchern und anderen geht es nicht.", json!({
            "id": { "type": "string", "description": "Was verschoben wird" },
            "to": { "type": "string", "description": "ID des neuen Orts" },
        }), &["id", "to"], false, false));
        list.push(tool("add_comment", "Kommentar schreiben", "Schreibt einen Kommentar an einen Listenpunkt. Im Verlauf steht, dass er über MCP kam.", json!({
            "id": { "type": "string", "description": "ID des Listenpunkts" },
            "text": { "type": "string" },
        }), &["id", "text"], false, false));
    }
    if r.setup {
        list.push(tool("create_list", "Liste anlegen", "Legt eine neue Liste an, mit den LOP-Feldern (Nummer, Status, Priorität, Fällig, Zuständig, Wiedervorlage, Tags, Wiederholung) oder nur mit Status.", json!({
            "parent_id": { "type": "string", "description": "ID von Notizbuch, Abschnitt oder Seite" },
            "title": { "type": "string" },
            "template": { "type": "string", "enum": ["lop", "leer"], "description": "Standard lop" },
            "prefix": { "type": "string", "description": "Vorsatz der Nummern, z. B. LOP für LOP-001" },
        }), &["parent_id", "title"], false, false));
        list.push(tool("update_fields", "Felder einrichten", "Legt Felder einer Liste an, benennt sie um und pflegt Auswahlwerte (anlegen, umbenennen, Farbe). Löschen und den Typ ändern geht nur in Nexora.", json!({
            "list_id": { "type": "string" },
            "add": { "type": "array", "description": "Neue Felder, z. B. [{\"name\": \"Standort\", \"type\": \"select\", \"options\": [\"Halle 1\", \"Halle 2\"]}]. Typen: text, number, select, multi, date, person, checkbox, link, status, nr, repeat", "items": { "type": "object" } },
            "rename": { "type": "object", "description": "Felder umbenennen, z. B. {\"Fällig\": \"Termin\"}" },
            "options": { "type": "object", "description": "Auswahlwerte je Feld, z. B. {\"Priorität\": {\"add\": [\"Sofort\"], \"rename\": {\"Mittel\": \"Normal\"}, \"color\": {\"Sofort\": \"rot\"}}}. Farben: grau, blau, petrol, grün, gelb, orange, rot, rosa oder #rrggbb" },
        }), &["list_id"], false, false));
    }
    list
}

// Die Werkzeuge selbst prüfen ihr Recht: die Liste kann das Programm noch von vorhin kennen
fn call_tool(path: &Path, name: &str, args: &Value) -> Result<Value, String> {
    let write = !matches!(name, "search_notes" | "list_children" | "read_page" | "list_items");
    let db = open(path, write)?;
    let r = rights(&db);
    if !r.enabled {
        return Err("Der Zugriff ist in Nexora ausgeschaltet (Einstellungen → KI).".into());
    }
    let allowed = match name {
        "create_page" | "create_item" | "create_section" => r.create,
        "update_page" | "update_item" | "move" | "add_comment" => r.edit,
        "create_list" | "update_fields" => r.setup,
        _ => r.read,
    };
    if !allowed {
        return Err(format!("Das Werkzeug {name} ist in Nexora nicht freigegeben (Einstellungen → KI)."));
    }
    match name {
        "search_notes" => search_notes(&db, r, args),
        "list_children" => list_children(&db, r, args),
        "read_page" => read_page(&db, r, args),
        "list_items" => list_items(&db, r, args),
        "create_page" => locked(&db, || create_page(&db, r, args)),
        "create_section" => locked(&db, || create_section(&db, r, args)),
        "create_item" => locked(&db, || create_item(&db, r, args)),
        "create_list" => locked(&db, || create_list(&db, r, args)),
        "update_fields" => locked(&db, || update_fields(&db, r, args)),
        "move" => locked(&db, || move_node(&db, r, args)),
        "add_comment" => locked(&db, || add_comment(&db, r, args)),
        "update_page" => locked(&db, || update_node(&db, r, args, "page")),
        _ => locked(&db, || update_node(&db, r, args, "row")),
    }
}

struct Node {
    id: String,
    parent: Option<String>,
    kind: String,
    title: String,
    body: String,
    props: Value,
    config: Value,
    locked: bool,
    area: Option<String>,
    updated: String,
}

fn read_node(db: &Connection, id: &str) -> Result<Option<Node>, String> {
    db.query_row(
        "SELECT id, parent_id, kind, title, body, props, config, locked, area, updated_at FROM nodes WHERE id = ?1 AND deleted_at IS NULL",
        [id],
        |r| {
            let json_of = |v: Option<String>| v.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
            Ok(Node {
                id: r.get(0)?,
                parent: r.get(1)?,
                kind: r.get(2)?,
                title: r.get(3)?,
                body: r.get(4)?,
                props: json_of(r.get(5)?),
                config: json_of(r.get(6)?),
                locked: r.get::<_, Option<i64>>(7)?.unwrap_or(0) != 0,
                area: r.get(8)?,
                updated: r.get(9)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())
}

// Kette von oben nach unten; None, wenn etwas davon gelöscht oder im gesperrten Bereich Privat liegt
fn chain(db: &Connection, r: Rights, id: &str) -> Result<Option<Vec<Node>>, String> {
    let mut nodes = Vec::new();
    let mut at = Some(id.to_string());
    while let Some(current) = at {
        if nodes.len() > 100 {
            return Ok(None);
        }
        let Some(node) = read_node(db, &current)? else { return Ok(None) };
        at = node.parent.clone();
        nodes.push(node);
    }
    nodes.reverse();
    let private = nodes.first().and_then(|n| n.area.as_deref()) == Some("privat");
    Ok(if private && !r.privat { None } else { Some(nodes) })
}

fn visible(db: &Connection, r: Rights, id: &str) -> Result<Vec<Node>, String> {
    chain(db, r, id)?.ok_or_else(|| format!("Eintrag {id} nicht gefunden oder nicht freigegeben"))
}

// Team-Notizbuch dieses Wurzeleintrags: sein Recht, sonst None. Ohne Tabelle (alte Datenbank) gibt es keine
fn team_level(db: &Connection, root: &Node) -> Option<String> {
    db.query_row("SELECT level FROM team_notebooks WHERE id = ?1", [&root.id], |r| r.get(0)).optional().unwrap_or(None)
}

// Wie READ_ONLY in db.js: in Team-Notizbüchern, die man nur lesen darf, schreibt nur der Abgleich
fn target(db: &Connection, r: Rights, id: &str) -> Result<Vec<Node>, String> {
    let nodes = visible(db, r, id)?;
    if team_level(db, &nodes[0]).as_deref() == Some("read") {
        return Err(format!("„{}“ ist ein Team-Notizbuch, das du nur lesen darfst.", nodes[0].title));
    }
    Ok(nodes)
}

fn path_text(nodes: &[Node]) -> String {
    nodes.iter().map(|n| if n.title.is_empty() { "Ohne Titel" } else { n.title.as_str() }).collect::<Vec<_>>().join(" / ")
}

fn secret_patterns() -> &'static (Vec<Regex>, Regex) {
    static PATTERNS: OnceLock<(Vec<Regex>, Regex)> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        // Wie secrets.js beim Einfügen
        let blocks = [
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
            r"\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}",
            r"\bAKIA[0-9A-Z]{16}\b",
            r"\bgh[pousr]_[A-Za-z0-9]{30,}\b",
            r"\bxox[abpr]-[A-Za-z0-9-]{10,}",
        ];
        let keyed = Regex::new(r#"(?i)\b(pass(?:wor[dt])?|pwd|kennwort|secret|token|api[-_]?key|client[-_]?secret|account[-_]?key|shared[-_]?access[-_]?key)\b["']?\s*[:=]\s*["']?([^\s"';,]{4,})"#).unwrap();
        (blocks.iter().map(|b| Regex::new(b).unwrap()).collect(), keyed)
    })
}

fn mask_secrets(text: &str) -> String {
    let (blocks, keyed) = secret_patterns();
    let mut out = text.to_string();
    for re in blocks {
        out = re.replace_all(&out, MASK).to_string();
    }
    keyed
        .replace_all(&out, |c: &regex::Captures| {
            let whole = &c[0];
            let value = c.get(2).unwrap().as_str();
            format!("{}{MASK}", &whole[..whole.len() - value.len()])
        })
        .to_string()
}

// Für das KI-Programm: ohne Strich-Zeilen von Zeichnungen und ohne Positionszeilen freier Seiten, Geheimes maskiert
fn clean_body(body: &str) -> String {
    let lines = body.lines().filter(|l| {
        let t = l.trim_start();
        !(t.starts_with("<!-- ink ") || t.starts_with("<!-- box ") || t.starts_with("<!-- nexora:"))
    });
    mask_secrets(lines.collect::<Vec<_>>().join("\n").trim())
}

fn text_arg<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    match args[key].as_str() {
        Some(s) if !s.trim().is_empty() => Ok(s),
        _ => Err(format!("{key} fehlt")),
    }
}

fn input_ok(args: &Value) -> Result<(), String> {
    for key in ["title", "body", "append"] {
        let len = args[key].as_str().map_or(0, str::len);
        if len > MAX_INPUT {
            return Err(format!("{key} ist zu lang"));
        }
    }
    Ok(())
}

fn search_notes(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    let words: Vec<String> = text_arg(args, "query")?.split_whitespace().filter(|w| w.chars().count() >= 3).map(|w| format!("\"{}\"", w.replace('"', "\"\""))).collect();
    if words.is_empty() {
        return Err("Jedes Suchwort braucht mindestens 3 Zeichen".into());
    }
    let limit = args["limit"].as_u64().unwrap_or(20).clamp(1, 50) as usize;
    let mut stmt = db
        .prepare("SELECT id, title, snippet(search, 2, '', '', '…', 32) FROM search WHERE search MATCH ?1 ORDER BY rank LIMIT ?2")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![words.join(" "), (limit * 5) as i64], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))
        .map_err(|e| e.to_string())?;
    let mut hits = Vec::new();
    for row in rows {
        let (id, title, snippet) = row.map_err(|e| e.to_string())?;
        if hits.len() == limit {
            break;
        }
        if let Some(nodes) = chain(db, r, &id)? {
            hits.push(json!({ "id": id, "title": title, "kind": nodes.last().unwrap().kind, "path": path_text(&nodes), "snippet": mask_secrets(&snippet) }));
        }
    }
    Ok(json!({ "results": hits }))
}

fn list_children(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    let parent = args["parent_id"].as_str().filter(|s| !s.is_empty());
    if let Some(p) = parent {
        visible(db, r, p)?;
    }
    let mut stmt = db
        .prepare("SELECT id, kind, title, area FROM nodes WHERE parent_id IS ?1 AND deleted_at IS NULL AND kind <> 'row' ORDER BY sort LIMIT 500")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![parent], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?)))
        .map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for row in rows {
        let (id, kind, title, area) = row.map_err(|e| e.to_string())?;
        if parent.is_none() && area.as_deref() == Some("privat") && !r.privat {
            continue;
        }
        items.push(json!({ "id": id, "kind": kind, "title": title }));
    }
    Ok(json!({ "items": items }))
}

fn fields_of(list: &Node) -> Vec<Value> {
    list.config["fields"].as_array().cloned().unwrap_or_default()
}

fn option_name(field: &Value, id: &Value) -> Value {
    let found = field["options"].as_array().and_then(|o| o.iter().find(|x| x["id"] == *id)).map(|x| x["name"].clone());
    found.unwrap_or_else(|| id.clone())
}

// Wert eines Felds so, wie ihn Menschen in Nexora sehen
fn shown(field: &Value, value: &Value, list: &Node) -> Value {
    match field["type"].as_str().unwrap_or_default() {
        "status" | "select" => option_name(field, value),
        "multi" => match value.as_array() {
            Some(items) => Value::Array(items.iter().map(|v| option_name(field, v)).collect()),
            None => value.clone(),
        },
        "nr" => {
            let prefix = list.config["prefix"].as_str().unwrap_or_default();
            match value.as_i64() {
                Some(n) if prefix.is_empty() => json!(n),
                Some(n) => json!(format!("{prefix}-{n:03}")),
                None => value.clone(),
            }
        }
        _ => value.clone(),
    }
}

fn shown_fields(row: &Node, list: Option<&Node>) -> Value {
    let mut out = Map::new();
    if let Some(list) = list {
        for f in fields_of(list) {
            let (Some(id), Some(name)) = (f["id"].as_str(), f["name"].as_str()) else { continue };
            let v = &row.props[id];
            if !v.is_null() && *v != json!("") && *v != json!([]) {
                out.insert(name.to_string(), shown(&f, v, list));
            }
        }
    }
    Value::Object(out)
}

fn read_page(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    let nodes = visible(db, r, text_arg(args, "id")?)?;
    let node = nodes.last().unwrap();
    let body = clean_body(&node.body);
    let cut = body.char_indices().nth(MAX_BODY).map(|(i, _)| i);
    let mut out = json!({
        "id": node.id,
        "kind": node.kind,
        "title": node.title,
        "path": path_text(&nodes),
        "updated_at": node.updated,
        "locked": node.locked,
        "body": cut.map_or(body.as_str(), |i| &body[..i]),
    });
    if cut.is_some() {
        out["truncated"] = json!(true);
    }
    if node.kind == "database" {
        let fields: Vec<Value> = fields_of(node)
            .iter()
            .map(|f| {
                let options: Vec<Value> = f["options"].as_array().map(|o| o.iter().map(|x| x["name"].clone()).collect()).unwrap_or_default();
                json!({ "name": f["name"], "type": f["type"], "options": options })
            })
            .collect();
        out["fields"] = json!(fields);
    }
    if node.kind == "row" {
        let list = nodes.len().checked_sub(2).map(|i| &nodes[i]);
        out["fields"] = shown_fields(node, list);
        let mut stmt = db.prepare("SELECT text, created_at FROM activity WHERE node_id = ?1 AND kind = 'comment' ORDER BY id").map_err(|e| e.to_string())?;
        let comments: Vec<Value> = stmt
            .query_map([&node.id], |row| Ok(json!({ "text": mask_secrets(&row.get::<_, String>(0)?), "at": row.get::<_, String>(1)? })))
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        out["comments"] = json!(comments);
    }
    Ok(out)
}

fn is_done(row: &Node, list: &Node) -> bool {
    fields_of(list).iter().filter(|f| f["type"] == "status").any(|f| {
        let id = f["id"].as_str().unwrap_or_default();
        f["options"].as_array().is_some_and(|o| o.iter().any(|x| x["id"] == row.props[id] && x["done"] == true))
    })
}

fn list_of(db: &Connection, r: Rights, id: &str) -> Result<Node, String> {
    let mut nodes = visible(db, r, id)?;
    let node = nodes.pop().unwrap();
    if node.kind != "database" {
        return Err(format!("{id} ist keine Liste"));
    }
    Ok(node)
}

fn list_items(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    let list = list_of(db, r, text_arg(args, "list_id")?)?;
    let with_done = args["include_done"].as_bool().unwrap_or(false);
    let limit = args["limit"].as_u64().unwrap_or(100).clamp(1, 500) as usize;
    let mut stmt = db.prepare("SELECT id FROM nodes WHERE parent_id = ?1 AND kind = 'row' AND deleted_at IS NULL ORDER BY sort").map_err(|e| e.to_string())?;
    let ids: Vec<String> = stmt.query_map([&list.id], |row| row.get(0)).map_err(|e| e.to_string())?.filter_map(Result::ok).collect();
    let mut items = Vec::new();
    for id in ids {
        let Some(row) = read_node(db, &id)? else { continue };
        if !with_done && is_done(&row, &list) {
            continue;
        }
        if items.len() == limit {
            break;
        }
        items.push(json!({ "id": row.id, "title": row.title, "fields": shown_fields(&row, Some(&list)) }));
    }
    Ok(json!({ "list": list.title, "items": items }))
}

fn new_id() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("Zufallszahlen");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

fn insert_node(db: &Connection, id: &str, parent: &str, kind: &str, title: &str, body: &str, props: Option<String>) -> Result<(), String> {
    db.execute(
        "INSERT INTO nodes (id, parent_id, kind, title, body, props, sort, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, CAST(strftime('%s', 'now') AS REAL) * 1000, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        params![id, parent, kind, title, body, props],
    )
    .map_err(|e| e.to_string())?;
    note(db, id, "Über MCP angelegt")
}

fn note(db: &Connection, id: &str, text: &str) -> Result<(), String> {
    db.execute("INSERT INTO activity (node_id, kind, text) VALUES (?1, 'change', ?2)", params![id, text]).map_err(|e| e.to_string())?;
    // Signal an die laufende App: sie fragt "extern" alle 2 s ab, lädt nach und zeigt den Hinweis
    let title: String = db.query_row("SELECT title FROM nodes WHERE id = ?1", [id], |r| r.get(0)).unwrap_or_default();
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or_default();
    let signal = json!({ "at": at.to_string(), "id": id, "text": format!("{text} · {}", if title.is_empty() { "Ohne Titel" } else { &title }) });
    db.execute("INSERT INTO settings (key, value) VALUES ('extern', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [signal.to_string()])
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn create_page(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    input_ok(args)?;
    let parent = text_arg(args, "parent_id")?;
    let nodes = target(db, r, parent)?;
    if !matches!(nodes.last().unwrap().kind.as_str(), "notebook" | "section" | "page") {
        return Err("Seiten gehören in ein Notizbuch, einen Abschnitt oder unter eine Seite".into());
    }
    let id = new_id();
    insert_node(db, &id, parent, "page", text_arg(args, "title")?, args["body"].as_str().unwrap_or_default(), None)?;
    Ok(json!({ "id": id, "created": true }))
}

fn find_field<'a>(fields: &'a [Value], key: &str) -> Option<&'a Value> {
    let low = key.to_lowercase();
    fields.iter().find(|f| f["id"] == key).or_else(|| fields.iter().find(|f| f["name"].as_str().is_some_and(|n| n.to_lowercase() == low)))
}

fn field_value(field: &Value, input: &Value) -> Result<Value, String> {
    let name = field["name"].as_str().unwrap_or_default();
    let options = || field["options"].as_array().cloned().unwrap_or_default();
    let pick = |wanted: &Value| -> Result<Value, String> {
        let text = wanted.as_str().unwrap_or_default().to_lowercase();
        let hit = options().into_iter().find(|o| o["id"] == *wanted || o["name"].as_str().is_some_and(|n| n.to_lowercase() == text));
        hit.map(|o| o["id"].clone()).ok_or_else(|| {
            let names: Vec<String> = options().iter().filter_map(|o| o["name"].as_str().map(String::from)).collect();
            format!("{name}: „{}“ gibt es nicht, möglich sind: {}", wanted.as_str().unwrap_or_default(), names.join(", "))
        })
    };
    match field["type"].as_str().unwrap_or_default() {
        "status" | "select" => pick(input),
        "multi" => {
            let list = input.as_array().cloned().unwrap_or_else(|| vec![input.clone()]);
            // Tags dürfen neu sein (ID ist der Name), andere Mehrfachauswahlen nicht
            let free = field["id"] == "tags";
            let picked: Result<Vec<Value>, String> = list.iter().map(|v| if free { pick(v).or_else(|_| Ok(v.clone())) } else { pick(v) }).collect();
            Ok(Value::Array(picked?))
        }
        "date" => match input.as_str() {
            Some(d) if is_date(d) => Ok(input.clone()),
            _ => Err(format!("{name}: Datum als JJJJ-MM-TT, optional mit Uhrzeit JJJJ-MM-TTTHH:MM")),
        },
        "number" => input.as_f64().map(|_| input.clone()).ok_or_else(|| format!("{name}: Zahl erwartet")),
        "checkbox" => input.as_bool().map(|_| input.clone()).ok_or_else(|| format!("{name}: true oder false erwartet")),
        "text" | "link" => input.as_str().map(|_| input.clone()).ok_or_else(|| format!("{name}: Text erwartet")),
        "person" => {
            let ok = input.is_string() || input.as_array().is_some_and(|a| a.iter().all(Value::is_string));
            if ok {
                Ok(input.clone())
            } else {
                Err(format!("{name}: Name oder Liste von Namen erwartet"))
            }
        }
        other => Err(format!("{name}: Felder vom Typ {other} lassen sich hier nicht setzen")),
    }
}

fn is_date(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| r.into_iter().all(|i| b[i].is_ascii_digit());
    match b.len() {
        10 => digits(0..4) && b[4] == b'-' && digits(5..7) && b[7] == b'-' && digits(8..10),
        16 => digits(0..4) && b[4] == b'-' && digits(5..7) && b[7] == b'-' && digits(8..10) && b[10] == b'T' && digits(11..13) && b[13] == b':' && digits(14..16),
        _ => false,
    }
}

// Felder aus der Eingabe in props übernehmen; neue Tags kommen in die Liste, wie in Nexora selbst
// fresh: fehlende Auswahlwerte gleich anlegen (Recht Listen einrichten)
fn apply_fields(list: &mut Node, props: &mut Map<String, Value>, input: &Value, fresh: bool) -> Result<Vec<String>, String> {
    let mut changed = Vec::new();
    let Some(input) = input.as_object() else { return Ok(changed) };
    for (key, value) in input {
        if fresh && !value.is_null() {
            add_options(list, key, value)?;
        }
        let fields = fields_of(list);
        let field = find_field(&fields, key).ok_or_else(|| {
            let names: Vec<&str> = fields.iter().filter_map(|f| f["name"].as_str()).collect();
            format!("Feld „{key}“ gibt es nicht, vorhanden: {}", names.join(", "))
        })?;
        let id = field["id"].as_str().unwrap_or_default().to_string();
        if value.is_null() {
            props.remove(&id);
        } else {
            let v = field_value(field, value)?;
            if id == "tags" {
                add_tags(list, &v);
            }
            props.insert(id, v);
        }
        changed.push(field["name"].as_str().unwrap_or_default().to_string());
    }
    Ok(changed)
}

fn add_tags(list: &mut Node, tags: &Value) {
    let Some(fields) = list.config["fields"].as_array_mut() else { return };
    let Some(field) = fields.iter_mut().find(|f| f["id"] == "tags") else { return };
    let Some(options) = field["options"].as_array_mut() else { return };
    for tag in tags.as_array().into_iter().flatten() {
        if !options.iter().any(|o| o["id"] == *tag) {
            options.push(json!({ "id": tag, "name": tag }));
        }
    }
}

// Schreibsperre schon beim Lesen: sonst überschreibt MCP, was die App seitdem geändert hat, oder vergibt eine Nummer doppelt
fn locked(db: &Connection, f: impl FnOnce() -> Result<Value, String>) -> Result<Value, String> {
    db.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let done = f();
    db.execute_batch(if done.is_ok() { "COMMIT" } else { "ROLLBACK" }).map_err(|e| e.to_string())?;
    done
}

fn create_item(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    input_ok(args)?;
    let fresh = new_values(r, args)?;
    let mut list = list_of(db, r, text_arg(args, "list_id")?)?;
    target(db, r, &list.id)?;
    let title = text_arg(args, "title")?;
    let mut props = Map::new();
    let fields = fields_of(&list);
    // Wie beim Anlegen in Nexora: erster Status und die nächste Nummer
    if let Some(status) = fields.iter().find(|f| f["type"] == "status") {
        if let (Some(id), Some(first)) = (status["id"].as_str(), status["options"].get(0)) {
            props.insert(id.to_string(), first["id"].clone());
        }
    }
    apply_fields(&mut list, &mut props, &args["fields"], fresh)?;
    let mut nr = None;
    if fields.iter().any(|f| f["type"] == "nr") {
        let next = next_nr(db, &list)?;
        props.insert("nr".into(), json!(next));
        list.config["nextNr"] = json!(next + 1);
        nr = Some(shown(&json!({ "type": "nr" }), &json!(next), &list));
    }
    let id = new_id();
    insert_node(db, &id, &list.id, "row", title, args["body"].as_str().unwrap_or_default(), Some(Value::Object(props).to_string()))?;
    db.execute("UPDATE nodes SET config = ?1 WHERE id = ?2", params![list.config.to_string(), list.id]).map_err(|e| e.to_string())?;
    Ok(json!({ "id": id, "nr": nr, "created": true }))
}

fn update_node(db: &Connection, r: Rights, args: &Value, kind: &str) -> Result<Value, String> {
    input_ok(args)?;
    let id = text_arg(args, "id")?;
    let fresh = new_values(r, args)?;
    let mut nodes = target(db, r, id)?;
    let node = nodes.pop().unwrap();
    if node.kind != kind {
        return Err(format!("{id} ist vom Typ {}, das passende Werkzeug ist ein anderes", node.kind));
    }
    if node.locked {
        return Err("Die Seite ist in Nexora gesperrt".into());
    }
    let mut changed = Vec::new();
    let mut body = node.body.clone();
    let new_body = args["body"].as_str();
    let append = args["append"].as_str().filter(|a| !a.is_empty());
    if new_body.is_some() || append.is_some() {
        // Strich-Zeilen und Positionen sieht das KI-Programm nicht; es würde sie beim Zurückschreiben löschen
        if body.contains("<!-- ink ") || body.contains("<!-- nexora:") {
            return Err("Diese Seite enthält Zeichnungen oder ist frei angeordnet, ihren Text bitte in Nexora ändern".into());
        }
        if let Some(text) = new_body {
            if text.contains(MASK) && !body.contains(MASK) {
                return Err("Der neue Text enthält maskierte Stellen (••••••) und würde sie überschreiben. Bitte append verwenden.".into());
            }
            body = text.to_string();
        }
        if let Some(text) = append {
            body = if body.trim().is_empty() { text.to_string() } else { format!("{}\n\n{text}", body.trim_end()) };
        }
        changed.push("Text".to_string());
    }
    let title = match args["title"].as_str() {
        Some(t) if !t.trim().is_empty() => {
            changed.push("Titel".to_string());
            t.to_string()
        }
        _ => node.title.clone(),
    };
    let mut props = node.props.as_object().cloned().unwrap_or_default();
    let mut list = nodes.pop();
    if !args["fields"].is_null() {
        let Some(owner) = list.as_mut().filter(|l| l.kind == "database") else {
            return Err("Felder gibt es nur bei Listenpunkten in einer Liste".into());
        };
        changed.extend(apply_fields(owner, &mut props, &args["fields"], fresh)?);
    }
    if changed.is_empty() {
        return Err("Nichts zu ändern: title, body, append oder fields angeben".into());
    }
    db.execute(
            "UPDATE nodes SET title = ?1, body = ?2, props = ?3, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?4",
            params![title, body, if node.kind == "row" { Some(Value::Object(props).to_string()) } else { None }, id],
        )
        .map_err(|e| e.to_string())?;
    if let Some(l) = list.as_ref().filter(|l| l.kind == "database") {
        db.execute("UPDATE nodes SET config = ?1 WHERE id = ?2", params![l.config.to_string(), l.id]).map_err(|e| e.to_string())?;
    }
    note(db, id, &format!("Über MCP geändert: {}", changed.join(", ")))?;
    Ok(json!({ "id": id, "changed": changed }))
}

// Nächste freie Nummer einer Liste. Wie reserveSql in nodewrite.js: auch schon vergebene zählen, samt Papierkorb
fn next_nr(db: &Connection, list: &Node) -> Result<i64, String> {
    let used: i64 = db
        .query_row(
            "SELECT COALESCE(MAX(CASE WHEN json_valid(props) THEN CAST(json_extract(props, '$.nr') AS INTEGER) END), 0) FROM nodes WHERE parent_id = ?1 AND kind = 'row'",
            [&list.id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(list.config["nextNr"].as_i64().unwrap_or(1).max(used + 1))
}

fn new_values(r: Rights, args: &Value) -> Result<bool, String> {
    let on = args["new_values"].as_bool() == Some(true);
    if on && !r.setup {
        return Err("Neue Auswahlwerte anzulegen braucht das Recht Listen einrichten (Einstellungen → KI).".into());
    }
    Ok(on)
}

fn short_id() -> String {
    new_id()[..8].to_string()
}

fn clean_name(text: &str, what: &str) -> Result<String, String> {
    let t = text.trim();
    if t.is_empty() || t.chars().count() > 100 {
        return Err(format!("{what} fehlt oder ist länger als 100 Zeichen"));
    }
    Ok(t.to_string())
}

// Farben wie CHIP_COLORS in fields.js, auch mit deutschem Namen
fn color_of(input: &str) -> Result<String, String> {
    let low = input.trim().to_lowercase().replace('ü', "ue");
    if ["grau", "blau", "petrol", "gruen", "gelb", "orange", "rot", "rosa"].contains(&low.as_str())
        || (low.len() == 7 && low.starts_with('#') && low[1..].chars().all(|c| c.is_ascii_hexdigit()))
    {
        return Ok(low);
    }
    Err(format!("Farbe „{input}“ gibt es nicht. Möglich sind Grau, Blau, Petrol, Grün, Gelb, Orange, Rot, Rosa oder #rrggbb"))
}

fn same_name(a: &Value, b: &str) -> bool {
    a.as_str().is_some_and(|x| x.to_lowercase() == b.to_lowercase())
}

// Fehlende Auswahlwerte eines Felds anlegen, wie „Neuer Wert“ in Nexora
fn add_options(list: &mut Node, key: &str, value: &Value) -> Result<(), String> {
    let Some(fields) = list.config["fields"].as_array_mut() else { return Ok(()) };
    let low = key.to_lowercase();
    let Some(field) = fields.iter_mut().find(|f| f["id"] == key || same_name(&f["name"], &low)) else { return Ok(()) };
    if !matches!(field["type"].as_str(), Some("status" | "select" | "multi")) || field["id"] == "tags" {
        return Ok(());
    }
    let wanted = value.as_array().cloned().unwrap_or_else(|| vec![value.clone()]);
    for w in wanted {
        let Some(name) = w.as_str() else { continue };
        let options = field["options"].as_array().cloned().unwrap_or_default();
        if options.iter().any(|o| o["id"] == w || same_name(&o["name"], name)) {
            continue;
        }
        let name = clean_name(name, "Auswahlwert")?;
        let mut options = options;
        options.push(json!({ "id": short_id(), "name": name, "color": "grau" }));
        field["options"] = Value::Array(options);
    }
    Ok(())
}

fn create_section(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    input_ok(args)?;
    let parent = text_arg(args, "parent_id")?;
    let nodes = target(db, r, parent)?;
    if !matches!(nodes.last().unwrap().kind.as_str(), "notebook" | "section") {
        return Err("Abschnitte gehören in ein Notizbuch oder einen Abschnitt".into());
    }
    let title = clean_name(text_arg(args, "title")?, "Titel")?;
    let id = new_id();
    insert_node(db, &id, parent, "section", &title, "", None)?;
    Ok(json!({ "id": id, "created": true }))
}

fn create_list(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    input_ok(args)?;
    let parent = text_arg(args, "parent_id")?;
    let nodes = target(db, r, parent)?;
    if !matches!(nodes.last().unwrap().kind.as_str(), "notebook" | "section" | "page") {
        return Err("Listen gehören in ein Notizbuch, einen Abschnitt oder unter eine Seite".into());
    }
    let title = clean_name(text_arg(args, "title")?, "Titel")?;
    let lop: Value = serde_json::from_str(LOP_FIELDS).map_err(|e| e.to_string())?;
    let (fields, prefix) = match args["template"].as_str().unwrap_or("lop") {
        "lop" => (lop.clone(), args["prefix"].as_str().unwrap_or("LOP")),
        "leer" => (json!([lop[1].clone()]), args["prefix"].as_str().unwrap_or("")),
        other => return Err(format!("Vorlage „{other}“ gibt es nicht, möglich sind lop und leer")),
    };
    if prefix.chars().count() > 20 || prefix.chars().any(char::is_whitespace) {
        return Err("Der Vorsatz darf höchstens 20 Zeichen ohne Leerzeichen haben".into());
    }
    let config = json!({ "fields": fields, "prefix": prefix, "nextNr": 1, "view": "table", "hideDone": true });
    let id = new_id();
    insert_node(db, &id, parent, "database", &title, "", None)?;
    db.execute("UPDATE nodes SET config = ?1 WHERE id = ?2", params![config.to_string(), id]).map_err(|e| e.to_string())?;
    Ok(json!({ "id": id, "created": true, "fields": fields.as_array().map(|f| f.iter().map(|x| x["name"].clone()).collect::<Vec<_>>()) }))
}

fn update_fields(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    input_ok(args)?;
    let nodes = target(db, r, text_arg(args, "list_id")?)?;
    let list = nodes.last().unwrap();
    if list.kind != "database" {
        return Err(format!("{} ist keine Liste", list.id));
    }
    let mut fields = fields_of(list);
    let mut changed: Vec<String> = Vec::new();
    let index = |fields: &[Value], key: &str| {
        fields.iter().position(|f| f["id"] == key || same_name(&f["name"], key)).ok_or_else(|| format!("Feld „{key}“ gibt es nicht"))
    };
    let taken = |fields: &[Value], name: &str, except: Option<usize>| fields.iter().enumerate().any(|(i, f)| Some(i) != except && same_name(&f["name"], name));
    for add in args["add"].as_array().into_iter().flatten() {
        let name = clean_name(add["name"].as_str().unwrap_or_default(), "Feldname")?;
        let ty = add["type"].as_str().unwrap_or_default();
        if !FIELD_TYPES.contains(&ty) {
            return Err(format!("Feldtyp „{ty}“ geht nicht, möglich sind: {}", FIELD_TYPES.join(", ")));
        }
        if taken(&fields, &name, None) {
            return Err(format!("Ein Feld „{name}“ gibt es schon"));
        }
        if ["status", "nr", "repeat"].contains(&ty) && fields.iter().any(|f| f["type"] == ty) {
            return Err(format!("Ein Feld vom Typ {ty} hat diese Liste schon"));
        }
        // Nummer und Wiederholung lesen feste IDs, wie in Nexora
        let id = match ty {
            "nr" | "repeat" if !fields.iter().any(|f| f["id"] == ty) => ty.to_string(),
            _ => short_id(),
        };
        let mut field = json!({ "id": id, "name": name, "type": ty });
        if matches!(ty, "status" | "select" | "multi") {
            let mut options: Vec<Value> = Vec::new();
            for o in add["options"].as_array().into_iter().flatten() {
                let n = clean_name(o.as_str().unwrap_or_default(), "Auswahlwert")?;
                if !options.iter().any(|x| same_name(&x["name"], &n)) {
                    options.push(json!({ "id": short_id(), "name": n, "color": "grau" }));
                }
            }
            if ty == "status" {
                if options.is_empty() {
                    options.push(json!({ "id": short_id(), "name": "Offen", "color": "grau" }));
                }
                if !options.iter().any(|x| same_name(&x["name"], "Erledigt")) {
                    options.push(json!({ "id": short_id(), "name": "Erledigt", "color": "gruen", "done": true }));
                }
            }
            field["options"] = Value::Array(options);
        }
        fields.push(field);
        changed.push(format!("Feld „{name}“ angelegt"));
    }
    for (old, new) in args["rename"].as_object().into_iter().flatten() {
        let i = index(&fields, old)?;
        let new = clean_name(new.as_str().unwrap_or_default(), "Neuer Feldname")?;
        if taken(&fields, &new, Some(i)) {
            return Err(format!("Ein Feld „{new}“ gibt es schon"));
        }
        changed.push(format!("Feld „{}“ heißt jetzt „{new}“", fields[i]["name"].as_str().unwrap_or_default()));
        fields[i]["name"] = json!(new);
    }
    for (key, ops) in args["options"].as_object().into_iter().flatten() {
        let i = index(&fields, key)?;
        let field_name = fields[i]["name"].as_str().unwrap_or_default().to_string();
        if !matches!(fields[i]["type"].as_str(), Some("status" | "select" | "multi")) {
            return Err(format!("Feld „{field_name}“ hat keine Auswahlwerte"));
        }
        let tags = fields[i]["id"] == "tags";
        let mut options = fields[i]["options"].as_array().cloned().unwrap_or_default();
        let at = |options: &[Value], name: &str| options.iter().position(|o| same_name(&o["name"], name));
        for n in ops["add"].as_array().into_iter().flatten() {
            let n = clean_name(n.as_str().unwrap_or_default(), "Auswahlwert")?;
            if at(&options, &n).is_none() {
                // Bei Tags ist die ID der Name selbst
                options.push(json!({ "id": if tags { n.clone() } else { short_id() }, "name": n, "color": "grau" }));
                changed.push(format!("{field_name}: „{n}“ angelegt"));
            }
        }
        for (old, new) in ops["rename"].as_object().into_iter().flatten() {
            let j = at(&options, old).ok_or_else(|| format!("{field_name}: „{old}“ gibt es nicht"))?;
            let new = clean_name(new.as_str().unwrap_or_default(), "Neuer Name")?;
            if at(&options, &new).is_some_and(|k| k != j) {
                return Err(format!("{field_name}: „{new}“ gibt es schon"));
            }
            if tags {
                return Err("Tags lassen sich nur in Nexora umbenennen, weil ihr Name zugleich der gespeicherte Wert ist".into());
            }
            options[j]["name"] = json!(new);
            changed.push(format!("{field_name}: „{old}“ heißt jetzt „{new}“"));
        }
        for (name, color) in ops["color"].as_object().into_iter().flatten() {
            let j = at(&options, name).ok_or_else(|| format!("{field_name}: „{name}“ gibt es nicht"))?;
            options[j]["color"] = json!(color_of(color.as_str().unwrap_or_default())?);
            changed.push(format!("{field_name}: Farbe von „{name}“"));
        }
        fields[i]["options"] = Value::Array(options);
    }
    if changed.is_empty() {
        return Err("Nichts zu ändern: add, rename oder options angeben".into());
    }
    let mut config = list.config.clone();
    config["fields"] = Value::Array(fields);
    db.execute("UPDATE nodes SET config = ?1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?2", params![config.to_string(), list.id])
        .map_err(|e| e.to_string())?;
    note(db, &list.id, &format!("Über MCP: {}", changed.join(", ")))?;
    Ok(json!({ "id": list.id, "changed": changed }))
}

fn move_node(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    let id = text_arg(args, "id")?;
    let from = target(db, r, id)?;
    let dest = target(db, r, text_arg(args, "to")?)?;
    let (node, goal) = (from.last().unwrap(), dest.last().unwrap());
    let fits = match node.kind.as_str() {
        "row" => goal.kind == "database",
        "page" | "database" => matches!(goal.kind.as_str(), "notebook" | "section" | "page"),
        "section" => matches!(goal.kind.as_str(), "notebook" | "section"),
        _ => false,
    };
    if !fits {
        return Err(format!("{} lässt sich nicht nach „{}“ ({}) verschieben. Punkte gehören in Listen, Abschnitte in Notizbücher oder Abschnitte", node.kind, goal.title, goal.kind));
    }
    if dest.iter().any(|n| n.id == node.id) {
        return Err("Ein Eintrag lässt sich nicht in sich selbst verschieben".into());
    }
    if node.parent.as_deref() == Some(goal.id.as_str()) {
        return Err(format!("„{}“ liegt schon dort", node.title));
    }
    if from[0].id != dest[0].id && (team_level(db, &from[0]).is_some() || team_level(db, &dest[0]).is_some()) {
        return Err("Zwischen einem Team-Notizbuch und anderen Notizbüchern bitte in Nexora verschieben.".into());
    }
    let mut props = node.props.clone();
    let mut nr = None;
    if node.kind == "row" && fields_of(goal).iter().any(|f| f["type"] == "nr") {
        let next = next_nr(db, goal)?;
        props["nr"] = json!(next);
        db.execute("UPDATE nodes SET config = json_set(config, '$.nextNr', ?1) WHERE id = ?2", params![next + 1, goal.id]).map_err(|e| e.to_string())?;
        nr = Some(shown(&json!({ "type": "nr" }), &json!(next), goal));
    }
    db.execute(
        "UPDATE nodes SET parent_id = ?1, props = CASE WHEN kind = 'row' THEN ?2 ELSE props END, sort = CAST(strftime('%s', 'now') AS REAL) * 1000,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?3",
        params![goal.id, props.to_string(), node.id],
    )
    .map_err(|e| e.to_string())?;
    let was = path_text(&from[..from.len() - 1]);
    note(db, &node.id, &format!("Über MCP verschoben: {was} → {}", path_text(&dest)))?;
    Ok(json!({ "id": node.id, "moved_to": path_text(&dest), "nr": nr }))
}

fn add_comment(db: &Connection, r: Rights, args: &Value) -> Result<Value, String> {
    let nodes = target(db, r, text_arg(args, "id")?)?;
    let node = nodes.last().unwrap();
    if node.kind != "row" {
        return Err("Kommentare gibt es nur an Listenpunkten".into());
    }
    let text = text_arg(args, "text")?.trim();
    if text.len() > 20_000 {
        return Err("Der Kommentar ist zu lang".into());
    }
    // Ohne Absender wie ein eigener Kommentar: sonst gälte er im Team als fremd und würde nicht abgeglichen
    db.execute("INSERT INTO activity (node_id, kind, text) VALUES (?1, 'comment', ?2)", params![node.id, text]).map_err(|e| e.to_string())?;
    note(db, &node.id, "Über MCP kommentiert")?;
    Ok(json!({ "id": node.id, "commented": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const META: &str = r#""_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}"#;

    struct Fixture {
        path: PathBuf,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }

    // Die Tabellen wie nach den Migrationen, soweit der Server sie braucht
    fn fixture(name: &str, mcp: Option<&str>) -> Fixture {
        let path = std::env::temp_dir().join(format!("nexora-mcp-{name}-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE nodes (id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', props TEXT, config TEXT, locked INTEGER DEFAULT 0, area TEXT, sort REAL NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT NOT NULL DEFAULT '', deleted_at TEXT);
             CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
             CREATE TABLE team_notebooks (id TEXT PRIMARY KEY, level TEXT NOT NULL);
             CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT, kind TEXT, text TEXT, created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
             CREATE VIRTUAL TABLE search USING fts5(id UNINDEXED, title, body, extra, tokenize = 'trigram remove_diacritics 1');
             CREATE TRIGGER s_ai AFTER INSERT ON nodes BEGIN INSERT INTO search (id, title, body, extra) VALUES (new.id, new.title, new.body, ''); END;
             CREATE TRIGGER s_au AFTER UPDATE OF title, body ON nodes BEGIN DELETE FROM search WHERE id = old.id; INSERT INTO search (id, title, body, extra) VALUES (new.id, new.title, new.body, ''); END;
             INSERT INTO nodes (id, kind, title, sort) VALUES ('nb', 'notebook', 'Arbeit', 1);
             INSERT INTO nodes (id, parent_id, kind, title, body, sort) VALUES ('sec', 'nb', 'section', 'Kunden', '', 1);
             INSERT INTO nodes (id, parent_id, kind, title, body, sort) VALUES ('p1', 'sec', 'page', 'Serverraum', 'Der Serverraum ist kühl. Passwort: geheim123 steht hier. [[vault:abc|Admin]]', 1);
             INSERT INTO nodes (id, parent_id, kind, title, body, locked, sort) VALUES ('p2', 'sec', 'page', 'Gesperrt', 'Fest', 1, 2);
             INSERT INTO nodes (id, parent_id, kind, title, body, sort) VALUES ('p3', 'sec', 'page', 'Skizze', 'Text
<!-- nexora:zeichnung h=100 | t=pen c=text w=2 p=1,1 2,2 -->
Mehr', 3);
             INSERT INTO nodes (id, parent_id, kind, title, body, sort, deleted_at) VALUES ('p4', 'sec', 'page', 'Serverraum alt', 'weg', 4, 'x');
             INSERT INTO nodes (id, kind, title, area, sort) VALUES ('nbp', 'notebook', 'Privat', 'privat', 2);
             INSERT INTO nodes (id, parent_id, kind, title, body, sort) VALUES ('pp', 'nbp', 'page', 'Hobbykeller Serverraum', 'Privater Text', 1);",
        )
        .unwrap();
        let config = json!({ "prefix": "LOP", "nextNr": 7, "fields": [
            { "id": "nr", "name": "Nr.", "type": "nr" },
            { "id": "status", "name": "Status", "type": "status", "options": [{ "id": "offen", "name": "Offen" }, { "id": "erledigt", "name": "Erledigt", "done": true }] },
            { "id": "prio", "name": "Priorität", "type": "select", "options": [{ "id": "hoch", "name": "Hoch" }, { "id": "niedrig", "name": "Niedrig" }] },
            { "id": "due", "name": "Fällig", "type": "date" },
            { "id": "tags", "name": "Tags", "type": "multi", "options": [] },
        ] });
        db.execute("INSERT INTO nodes (id, parent_id, kind, title, config, sort) VALUES ('lst', 'nb', 'database', 'Offene Punkte', ?1, 2)", [config.to_string()]).unwrap();
        db.execute("INSERT INTO nodes (id, parent_id, kind, title, props, sort) VALUES ('r1', 'lst', 'row', 'Drucker', ?1, 1)", [json!({ "nr": 5, "status": "offen", "prio": "hoch" }).to_string()]).unwrap();
        db.execute("INSERT INTO nodes (id, parent_id, kind, title, props, sort) VALUES ('r2', 'lst', 'row', 'Fertig', ?1, 2)", [json!({ "nr": 6, "status": "erledigt" }).to_string()]).unwrap();
        db.execute("INSERT INTO activity (node_id, kind, text) VALUES ('r1', 'comment', 'Toner token=abcd1234 fehlt')", []).unwrap();
        if let Some(v) = mcp {
            db.execute("INSERT INTO settings (key, value) VALUES ('mcp', ?1)", [v]).unwrap();
        }
        Fixture { path }
    }

    fn server(f: &Fixture) -> Server {
        Server { db: f.path.clone(), version: "1.2.3".into(), legacy: false }
    }

    fn call(s: &mut Server, name: &str, args: Value) -> (bool, Value) {
        let line = json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": name, "arguments": args, "_meta": { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } } }).to_string();
        let r = s.handle(&line).unwrap();
        let result = &r["result"];
        assert_eq!(result["resultType"], "complete", "{r}");
        let text = result["content"][0]["text"].as_str().unwrap();
        (result["isError"] == true, serde_json::from_str(text).unwrap_or(json!(text)))
    }

    fn names(s: &mut Server) -> Vec<String> {
        let r = s.handle(&format!(r#"{{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{{{META}}}}}"#)).unwrap();
        assert_eq!(r["result"]["ttlMs"], 0);
        r["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn einrichten_verschieben_kommentieren() {
        let f = fixture("setup", Some(r#"{"enabled":true,"read":true,"create":true,"edit":true}"#));
        let mut s = server(&f);
        let db = || Connection::open(&f.path).unwrap();
        let config = |id: &str| -> Value { serde_json::from_str(&db().query_row("SELECT config FROM nodes WHERE id = ?1", [id], |r| r.get::<_, String>(0)).unwrap()).unwrap() };
        // Ohne das Recht Listen einrichten: weder Werkzeuge noch neue Werte
        assert!(!names(&mut s).contains(&"update_fields".to_string()));
        assert!(call(&mut s, "update_fields", json!({ "list_id": "lst", "add": [{ "name": "Ort", "type": "text" }] })).0);
        let (err, text) = call(&mut s, "create_item", json!({ "list_id": "lst", "title": "x", "fields": { "Priorität": "Sofort" }, "new_values": true }));
        assert!(err && text.as_str().unwrap().contains("Listen einrichten"));

        db().execute("UPDATE settings SET value = ?1 WHERE key = 'mcp'", [r#"{"enabled":true,"read":true,"create":true,"edit":true,"setup":true}"#]).unwrap();
        assert!(names(&mut s).iter().any(|n| n == "update_fields") && names(&mut s).iter().any(|n| n == "create_list"));

        // Felder anlegen, umbenennen, Auswahlwerte pflegen
        let (err, v) = call(&mut s, "update_fields", json!({ "list_id": "lst",
            "add": [{ "name": "Standort", "type": "select", "options": ["Halle 1", "Halle 2", "halle 1"] }, { "name": "Wiederholung", "type": "repeat" }],
            "rename": { "Fällig": "Termin" },
            "options": { "Priorität": { "add": ["Sofort"], "rename": { "Niedrig": "Später" }, "color": { "Sofort": "Grün" } } } }));
        assert!(!err, "{v}");
        let fields = config("lst")["fields"].as_array().unwrap().clone();
        let field = |name: &str| fields.iter().find(|f| f["name"] == name).unwrap().clone();
        assert_eq!(field("Standort")["options"].as_array().unwrap().len(), 2, "doppelte Namen nur einmal");
        assert_eq!(field("Wiederholung")["id"], "repeat");
        assert_eq!(field("Termin")["id"], "due", "Umbenennen behält die ID, die Werte bleiben");
        let prio = field("Priorität")["options"].as_array().unwrap().clone();
        assert_eq!(prio.iter().map(|o| o["name"].as_str().unwrap()).collect::<Vec<_>>(), ["Hoch", "Später", "Sofort"]);
        assert_eq!(prio[2]["color"], "gruen");
        assert_eq!(prio[1]["id"], "niedrig");
        // Fehler: Name doppelt, falscher Typ, Abhängigkeit, zweiter Status, Löschen gibt es nicht, falsche Farbe, Tags umbenennen
        for bad in [
            json!({ "add": [{ "name": "status", "type": "text" }] }), json!({ "add": [{ "name": "A", "type": "deps" }] }),
            json!({ "add": [{ "name": "Zweiter", "type": "status" }] }), json!({ "add": [{ "name": "A", "type": "nichts" }] }),
            json!({ "rename": { "Termin": "Priorität" } }), json!({ "rename": { "Gibtsnicht": "B" } }), json!({ "options": { "Termin": { "add": ["x"] } } }),
            json!({ "options": { "Priorität": { "color": { "Hoch": "lila" } } } }), json!({ "options": { "Tags": { "add": ["neu"], "rename": { "neu": "alt" } } } }),
            json!({ "remove": ["Termin"] }), json!({ "add": [{ "name": " ", "type": "text" }] }),
        ] {
            let mut a = bad.clone();
            a["list_id"] = json!("lst");
            assert!(call(&mut s, "update_fields", a).0, "{bad}");
        }
        assert_eq!(config("lst")["fields"].as_array().unwrap().len(), fields.len(), "nach Fehlern unverändert");

        // Neue Auswahlwerte beim Setzen
        let (err, v) = call(&mut s, "create_item", json!({ "list_id": "lst", "title": "Lager", "fields": { "Standort": "Halle 3", "Status": "Offen" }, "new_values": true }));
        assert!(!err, "{v}");
        assert!(config("lst")["fields"].as_array().unwrap().iter().any(|f| f["name"] == "Standort" && f["options"].as_array().unwrap().iter().any(|o| o["name"] == "Halle 3")));
        assert!(call(&mut s, "create_item", json!({ "list_id": "lst", "title": "x", "fields": { "Standort": "Halle 4" } })).0, "ohne new_values weiter ein Fehler");

        // Liste und Abschnitt anlegen
        let (err, v) = call(&mut s, "create_section", json!({ "parent_id": "nb", "title": "Projekte" }));
        assert!(!err, "{v}");
        let sec = v["id"].as_str().unwrap().to_string();
        assert!(call(&mut s, "create_section", json!({ "parent_id": "p1", "title": "x" })).0, "nicht unter Seiten");
        let (err, v) = call(&mut s, "create_list", json!({ "parent_id": sec, "title": "Neue LOP", "prefix": "NEU" }));
        assert!(!err, "{v}");
        let neu = v["id"].as_str().unwrap().to_string();
        let c = config(&neu);
        assert_eq!((c["prefix"].as_str(), c["nextNr"].as_i64(), c["fields"].as_array().unwrap().len()), (Some("NEU"), Some(1), 8));
        let (_, v) = call(&mut s, "create_list", json!({ "parent_id": "nb", "title": "Leer", "template": "leer" }));
        assert_eq!(config(v["id"].as_str().unwrap())["fields"].as_array().unwrap().len(), 1);
        assert!(call(&mut s, "create_list", json!({ "parent_id": "nb", "title": "x", "template": "kanban" })).0);

        // Verschieben: Punkt in die neue Liste bekommt dort Nummer 1, Seite in den Abschnitt
        let (err, v) = call(&mut s, "move", json!({ "id": "r1", "to": neu }));
        assert!(!err, "{v}");
        assert_eq!(v["nr"], "NEU-001");
        assert_eq!(config(&neu)["nextNr"], 2);
        let (_, v) = call(&mut s, "read_page", json!({ "id": "r1" }));
        assert_eq!(v["fields"]["Status"], "Offen");
        assert!(!call(&mut s, "move", json!({ "id": "p1", "to": sec })).0);
        for (id, to) in [("r1", "sec"), ("p1", "lst"), ("nb", "sec"), (sec.as_str(), sec.as_str()), ("p1", sec.as_str()), ("pp", "sec")] {
            assert!(call(&mut s, "move", json!({ "id": id, "to": to })).0, "{id} nach {to}");
        }

        // Kommentar ohne Absender, im Verlauf gekennzeichnet
        assert!(!call(&mut s, "add_comment", json!({ "id": "r1", "text": "Bitte bis Freitag" })).0);
        assert!(call(&mut s, "add_comment", json!({ "id": "p1", "text": "x" })).0, "nur an Punkten");
        assert!(call(&mut s, "add_comment", json!({ "id": "r1", "text": "  " })).0);
        let (_, v) = call(&mut s, "read_page", json!({ "id": "r1" }));
        assert_eq!(v["comments"].as_array().unwrap().last().unwrap()["text"], "Bitte bis Freitag");
        let traces: Vec<String> = db().prepare("SELECT text FROM activity WHERE node_id = 'r1' AND kind = 'change' ORDER BY id").unwrap().query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
        assert!(traces.iter().any(|t| t == "Über MCP verschoben: Arbeit / Offene Punkte → Arbeit / Projekte / Neue LOP"), "{traces:?}");
        assert!(traces.iter().any(|t| t == "Über MCP kommentiert"));
    }

    #[test]
    fn team_nur_lesen() {
        let f = fixture("team", Some(r#"{"enabled":true,"read":true,"create":true,"edit":true,"setup":true}"#));
        let mut s = server(&f);
        let db = Connection::open(&f.path).unwrap();
        db.execute_batch("INSERT INTO team_notebooks (id, level) VALUES ('nb', 'read');
            INSERT INTO nodes (id, kind, title, sort) VALUES ('nb2', 'notebook', 'Eigenes', 3);
            INSERT INTO nodes (id, parent_id, kind, title, sort) VALUES ('s2', 'nb2', 'section', 'Ablage', 1);").unwrap();
        let before: i64 = db.query_row("SELECT COUNT(*) + SUM(length(COALESCE(props, '')) + length(COALESCE(config, '')) + length(body)) FROM nodes", [], |r| r.get(0)).unwrap();
        let tries = [
            ("create_page", json!({ "parent_id": "sec", "title": "x" })), ("create_section", json!({ "parent_id": "nb", "title": "x" })),
            ("create_item", json!({ "list_id": "lst", "title": "x" })), ("create_list", json!({ "parent_id": "nb", "title": "x" })),
            ("update_page", json!({ "id": "p1", "append": "x" })), ("update_item", json!({ "id": "r1", "title": "x" })),
            ("update_fields", json!({ "list_id": "lst", "add": [{ "name": "x", "type": "text" }] })), ("add_comment", json!({ "id": "r1", "text": "x" })),
            ("move", json!({ "id": "p1", "to": "s2" })), ("move", json!({ "id": "p3", "to": "p1" })),
        ];
        for (name, args) in tries {
            let (err, text) = call(&mut s, name, args.clone());
            assert!(err && text.as_str().unwrap().contains("nur lesen"), "{name} {args}: {text}");
        }
        let after: i64 = db.query_row("SELECT COUNT(*) + SUM(length(COALESCE(props, '')) + length(COALESCE(config, '')) + length(body)) FROM nodes", [], |r| r.get(0)).unwrap();
        assert_eq!(before, after);
        // Lesen geht weiter; mit Recht Bearbeiten geht es wieder, aber nicht über die Grenze eines Team-Notizbuchs
        assert!(!call(&mut s, "read_page", json!({ "id": "p1" })).0);
        db.execute("UPDATE team_notebooks SET level = 'edit'", []).unwrap();
        assert!(!call(&mut s, "update_item", json!({ "id": "r1", "title": "Drucker neu" })).0);
        let (err, text) = call(&mut s, "move", json!({ "id": "p1", "to": "s2" }));
        assert!(err && text.as_str().unwrap().contains("Team-Notizbuch"), "{text}");
    }

    #[test]
    fn neuer_und_alter_client() {
        let f = fixture("proto", Some(r#"{"enabled":true,"read":true}"#));
        let mut s = server(&f);
        // Neu: server/discover ohne Handshake
        let r = s.handle(&format!(r#"{{"jsonrpc":"2.0","id":"d","method":"server/discover","params":{{{META}}}}}"#)).unwrap();
        assert_eq!(r["id"], "d");
        assert_eq!(r["result"]["supportedVersions"][0], MODERN);
        assert_eq!(r["result"]["resultType"], "complete");
        assert_eq!(r["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"], "nexora");
        // Unbekannte Version nennt, was geht
        let r = s.handle(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"1900-01-01","io.modelcontextprotocol/clientCapabilities":{}}}}"#).unwrap();
        assert_eq!(r["error"]["code"], -32022);
        assert_eq!(r["error"]["data"]["requested"], "1900-01-01");
        // Fehlende Pflichtangaben
        assert_eq!(s.handle(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#).unwrap()["error"]["code"], -32602);
        let r = s.handle(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28"}}}"#).unwrap();
        assert_eq!(r["error"]["code"], -32602);
        // Alt: initialize, danach ohne _meta
        let r = s.handle(r#"{"jsonrpc":"2.0","id":4,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}"#).unwrap();
        assert_eq!(r["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(r["result"]["serverInfo"]["version"], "1.2.3");
        assert!(r["result"]["capabilities"]["tools"].is_object());
        assert!(s.handle(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).is_none());
        let r = s.handle(r#"{"jsonrpc":"2.0","id":5,"method":"tools/list"}"#).unwrap();
        assert!(!r["result"]["tools"].as_array().unwrap().is_empty());
        assert!(s.handle(r#"{"jsonrpc":"2.0","id":6,"method":"ping"}"#).unwrap()["result"].is_object());
        // Unbekannte Dinge
        assert_eq!(s.handle(r#"{"jsonrpc":"2.0","id":7,"method":"gibtsnicht"}"#).unwrap()["error"]["code"], -32601);
        assert_eq!(s.handle("kein json").unwrap()["error"]["code"], -32700);
        assert_eq!(s.handle("[1]").unwrap()["error"]["code"], -32600);
        let r = s.handle(r#"{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"loesche_alles"}}"#).unwrap();
        assert_eq!(r["error"]["code"], -32602);
        // Unbekannte Version bei initialize: neueste alte
        let r = s.handle(r#"{"jsonrpc":"2.0","id":9,"method":"initialize","params":{"protocolVersion":"2000-01-01"}}"#).unwrap();
        assert_eq!(r["result"]["protocolVersion"], LEGACY[0]);
    }

    #[test]
    fn rechte_kommen_aus_den_einstellungen() {
        // Von Haus aus aus
        let f = fixture("aus", None);
        let mut s = server(&f);
        assert!(names(&mut s).is_empty());
        let (err, text) = call(&mut s, "read_page", json!({ "id": "p1" }));
        assert!(err);
        assert!(text.as_str().unwrap().contains("Einstellungen"));

        let f = fixture("lesen", Some(r#"{"enabled":true,"read":true}"#));
        let mut s = server(&f);
        assert_eq!(names(&mut s), ["search_notes", "list_children", "read_page", "list_items"]);
        assert!(call(&mut s, "create_page", json!({ "parent_id": "nb", "title": "x" })).0);
        assert!(call(&mut s, "update_page", json!({ "id": "p1", "append": "x" })).0);

        // Änderung wirkt sofort, auch ohne Neustart des Servers
        let db = Connection::open(&f.path).unwrap();
        db.execute("UPDATE settings SET value = '{\"enabled\":true,\"read\":false,\"create\":true,\"edit\":true}' WHERE key = 'mcp'", []).unwrap();
        assert_eq!(names(&mut s), ["create_page", "create_section", "create_item", "update_page", "update_item", "move", "add_comment"]);
        assert!(call(&mut s, "read_page", json!({ "id": "p1" })).0);
        db.execute("UPDATE settings SET value = '{\"enabled\":false,\"read\":true,\"create\":true,\"edit\":true}' WHERE key = 'mcp'", []).unwrap();
        assert!(names(&mut s).is_empty());
        assert!(call(&mut s, "list_children", json!({})).0);
    }

    #[test]
    fn lesen_und_suchen() {
        let f = fixture("read", Some(r#"{"enabled":true,"read":true}"#));
        let mut s = server(&f);
        let (err, v) = call(&mut s, "list_children", json!({}));
        assert!(!err);
        assert_eq!(v["items"].as_array().unwrap().len(), 1, "Privat bleibt draußen: {v}");
        let (_, v) = call(&mut s, "list_children", json!({ "parent_id": "lst" }));
        assert!(v["items"].as_array().unwrap().is_empty(), "Punkte nur über list_items");

        let (_, v) = call(&mut s, "read_page", json!({ "id": "p1" }));
        assert_eq!(v["path"], "Arbeit / Kunden / Serverraum");
        let body = v["body"].as_str().unwrap();
        assert!(!body.contains("geheim123"), "{body}");
        assert!(body.contains("Passwort: ••••••"), "{body}");
        assert!(body.contains("[[vault:abc|Admin]]"));

        let (_, v) = call(&mut s, "read_page", json!({ "id": "p3" }));
        assert_eq!(v["body"], "Text\nMehr", "keine Strich-Zeilen");

        let (_, v) = call(&mut s, "search_notes", json!({ "query": "serverraum" }));
        let hits = v["results"].as_array().unwrap();
        assert_eq!(hits.len(), 1, "ohne Gelöschtes und ohne Privat: {v}");
        assert_eq!(hits[0]["id"], "p1");
        assert!(!hits[0]["snippet"].as_str().unwrap().contains("geheim123"));
        assert!(call(&mut s, "search_notes", json!({ "query": "ab" })).0);

        for id in ["pp", "nbp", "p4", "gibtsnicht"] {
            assert!(call(&mut s, "read_page", json!({ "id": id })).0, "{id}");
        }

        let (_, v) = call(&mut s, "list_items", json!({ "list_id": "lst" }));
        let items = v["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "Erledigtes nur auf Wunsch");
        assert_eq!(items[0]["fields"]["Nr."], "LOP-005");
        assert_eq!(items[0]["fields"]["Status"], "Offen");
        assert_eq!(items[0]["fields"]["Priorität"], "Hoch");
        let (_, v) = call(&mut s, "list_items", json!({ "list_id": "lst", "include_done": true }));
        assert_eq!(v["items"].as_array().unwrap().len(), 2);
        assert!(call(&mut s, "list_items", json!({ "list_id": "p1" })).0);

        let (_, v) = call(&mut s, "read_page", json!({ "id": "r1" }));
        assert_eq!(v["fields"]["Priorität"], "Hoch");
        assert!(v["comments"][0]["text"].as_str().unwrap().contains("token=••••••"));
        let (_, v) = call(&mut s, "read_page", json!({ "id": "lst" }));
        assert_eq!(v["fields"][1]["options"][1], "Erledigt");
    }

    #[test]
    fn privat_nur_mit_freigabe() {
        let f = fixture("privat", Some(r#"{"enabled":true,"read":true,"create":true,"privat":true}"#));
        let mut s = server(&f);
        let (_, v) = call(&mut s, "list_children", json!({}));
        assert_eq!(v["items"].as_array().unwrap().len(), 2);
        assert!(!call(&mut s, "read_page", json!({ "id": "pp" })).0);
        let (_, v) = call(&mut s, "search_notes", json!({ "query": "serverraum" }));
        assert_eq!(v["results"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn anlegen() {
        let f = fixture("create", Some(r#"{"enabled":true,"read":true,"create":true}"#));
        let mut s = server(&f);
        let (err, v) = call(&mut s, "create_page", json!({ "parent_id": "sec", "title": "Neu", "body": "# Inhalt" }));
        assert!(!err, "{v}");
        let id = v["id"].as_str().unwrap().to_string();
        assert_eq!(id.len(), 36);
        let (_, v) = call(&mut s, "read_page", json!({ "id": id }));
        assert_eq!(v["body"], "# Inhalt");
        assert_eq!(v["path"], "Arbeit / Kunden / Neu");
        // Im gesperrten Privat und unter einer Liste nicht
        assert!(call(&mut s, "create_page", json!({ "parent_id": "nbp", "title": "x" })).0);
        assert!(call(&mut s, "create_page", json!({ "parent_id": "lst", "title": "x" })).0);
        assert!(call(&mut s, "create_page", json!({ "parent_id": "sec", "title": " " })).0);

        let (err, v) = call(&mut s, "create_item", json!({ "list_id": "lst", "title": "Punkt", "fields": { "Priorität": "niedrig", "due": "2026-12-24", "Tags": ["neu"] } }));
        assert!(!err, "{v}");
        assert_eq!(v["nr"], "LOP-007");
        let (_, v) = call(&mut s, "read_page", json!({ "id": v["id"] }));
        assert_eq!(v["fields"]["Status"], "Offen", "erster Status");
        assert_eq!(v["fields"]["Priorität"], "Niedrig");
        assert_eq!(v["fields"]["Fällig"], "2026-12-24");
        assert_eq!(v["fields"]["Tags"][0], "neu");
        let (_, v) = call(&mut s, "read_page", json!({ "id": "lst" }));
        assert_eq!(v["fields"][4]["options"][0], "neu", "neuer Tag steht in der Liste");
        let (_, v) = call(&mut s, "create_item", json!({ "list_id": "lst", "title": "Zweiter" }));
        assert_eq!(v["nr"], "LOP-008", "Zähler läuft weiter");

        // Zähler zurückgesetzt (Strg+Z) und Nummer 8 im Papierkorb: trotzdem nicht doppelt
        let db = Connection::open(&f.path).unwrap();
        db.execute_batch("UPDATE nodes SET config = json_set(config, '$.nextNr', 2) WHERE id = 'lst'; UPDATE nodes SET deleted_at = 'x' WHERE title = 'Zweiter'").unwrap();
        let (_, v) = call(&mut s, "create_item", json!({ "list_id": "lst", "title": "Dritter" }));
        assert_eq!(v["nr"], "LOP-009");

        // Vergibt die App gerade eine Nummer, wartet MCP und liest erst danach
        db.execute_batch("BEGIN IMMEDIATE; UPDATE nodes SET config = json_set(config, '$.nextNr', 20, '$.neu', 1) WHERE id = 'lst'").unwrap();
        let app = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            db.execute_batch("COMMIT").unwrap();
        });
        let (_, v) = call(&mut s, "create_item", json!({ "list_id": "lst", "title": "Vierter" }));
        app.join().unwrap();
        assert_eq!(v["nr"], "LOP-020");
        let kept: i64 = Connection::open(&f.path).unwrap().query_row("SELECT json_extract(config, '$.neu') FROM nodes WHERE id = 'lst'", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, 1, "Einstellung der App bleibt");

        let (err, text) = call(&mut s, "create_item", json!({ "list_id": "lst", "title": "x", "fields": { "Priorität": "Mega" } }));
        assert!(err);
        assert!(text.as_str().unwrap().contains("Hoch, Niedrig"));
        assert!(call(&mut s, "create_item", json!({ "list_id": "lst", "title": "x", "fields": { "Gibtsnicht": 1 } })).0);
        assert!(call(&mut s, "create_item", json!({ "list_id": "lst", "title": "x", "fields": { "Fällig": "morgen" } })).0);
        assert!(call(&mut s, "create_item", json!({ "list_id": "lst", "title": "x", "fields": { "Nr.": 99 } })).0);
    }

    #[test]
    fn bearbeiten() {
        let f = fixture("edit", Some(r#"{"enabled":true,"read":true,"edit":true}"#));
        let mut s = server(&f);
        let db = Connection::open(&f.path).unwrap();
        let body = |id: &str| db.query_row("SELECT body FROM nodes WHERE id = ?1", [id], |r| r.get::<_, String>(0)).unwrap();

        // Maskiertes darf das Original nicht überschreiben, Anhängen geht
        let (err, text) = call(&mut s, "update_page", json!({ "id": "p1", "body": "Passwort: ••••••" }));
        assert!(err);
        assert!(text.as_str().unwrap().contains("append"));
        assert!(body("p1").contains("geheim123"));
        let (err, v) = call(&mut s, "update_page", json!({ "id": "p1", "append": "Neue Zeile" }));
        assert!(!err, "{v}");
        assert!(body("p1").contains("geheim123") && body("p1").ends_with("\n\nNeue Zeile"));

        let (err, _) = call(&mut s, "update_page", json!({ "id": "p1", "title": "Anders", "body": "Ganz neu" }));
        assert!(!err);
        assert_eq!(body("p1"), "Ganz neu");
        let log: String = db.query_row("SELECT text FROM activity WHERE node_id = 'p1' ORDER BY id DESC", [], |r| r.get(0)).unwrap();
        assert_eq!(log, "Über MCP geändert: Text, Titel");
        let signal: Value = serde_json::from_str(&db.query_row("SELECT value FROM settings WHERE key = 'extern'", [], |r| r.get::<_, String>(0)).unwrap()).unwrap();
        assert_eq!((signal["id"].as_str(), signal["text"].as_str()), (Some("p1"), Some("Über MCP geändert: Text, Titel · Anders")));

        assert!(call(&mut s, "update_page", json!({ "id": "p2", "append": "x" })).0, "gesperrt");
        assert!(call(&mut s, "update_page", json!({ "id": "p3", "append": "x" })).0, "Zeichnung");
        assert!(body("p3").contains("zeichnung"));
        assert!(call(&mut s, "update_page", json!({ "id": "p1" })).0, "nichts zu ändern");
        assert!(call(&mut s, "update_page", json!({ "id": "pp", "append": "x" })).0, "Privat");
        assert!(call(&mut s, "update_page", json!({ "id": "r1", "append": "x" })).0, "falsches Werkzeug");

        let (err, v) = call(&mut s, "update_item", json!({ "id": "r1", "fields": { "Status": "Erledigt", "Priorität": null } }));
        assert!(!err, "{v}");
        let (_, v) = call(&mut s, "read_page", json!({ "id": "r1" }));
        assert_eq!(v["fields"]["Status"], "Erledigt");
        assert!(v["fields"].get("Priorität").is_none());
        assert_eq!(v["fields"]["Nr."], "LOP-005", "Nummer bleibt");
        assert!(call(&mut s, "update_item", json!({ "id": "p1", "fields": { "Status": "Erledigt" } })).0);
    }

    #[test]
    fn geheimes_wird_maskiert() {
        assert_eq!(mask_secrets("Kennwort = Sommer2026! ok"), "Kennwort = •••••• ok");
        assert_eq!(mask_secrets(r#""password": "abc12345""#), r#""password": "••••••""#);
        assert_eq!(mask_secrets("Der Token ist weg"), "Der Token ist weg");
        assert_eq!(mask_secrets("x AKIAABCDEFGHIJKLMNOP y"), "x •••••• y");
        assert_eq!(mask_secrets("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"), MASK);
    }

    #[test]
    fn datum_pruefen() {
        assert!(is_date("2026-12-24"));
        assert!(is_date("2026-12-24T14:30"));
        for bad in ["24.12.2026", "morgen", "2026-1-1", "2026-12-24 14:30", ""] {
            assert!(!is_date(bad), "{bad}");
        }
    }
}
