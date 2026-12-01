// Anmeldung am Team-Server über Microsoft Entra: Browser mit PKCE, Antwort auf einem freien localhost-Port.
// Der Token-Tausch passiert hier, weil Entra ihn für Desktop-Apps nicht aus dem Browser-Teil erlaubt.
// Der Erneuerungs-Token liegt mit Windows (DPAPI, nur dieser Benutzer) verschlüsselt im Datenordner,
// der Zugriffstoken nur im Speicher.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, Serialize, Deserialize)]
struct Config {
    tenant: String,
    #[serde(rename = "clientId")]
    client_id: String,
    authority: String,
    scope: String,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    server: String,
    config: Config,
    refresh: String, // leer: der Team-Server hat diesen PC abgemeldet
    // Kennung dieser Anmeldung für die Geräteliste, bei jeder Anmeldung neu. Fehlt bei Anmeldungen von vor 0.63.0
    #[serde(default)]
    device: String,
}

// Zugriffstoken und Ablauf, gehört zur Anmeldung device
#[derive(Clone)]
struct Session {
    device: String,
    token: String,
    until: Instant,
}

#[derive(Default, Clone)]
pub struct Team(Arc<Mutex<Option<Session>>>);

// team.bin immer nur hiermit lesen und ändern: eine noch laufende Erneuerung darf keine beendete Anmeldung zurückholen
static FILE: Mutex<()> = Mutex::new(());

const ENDED: &str = "Dieser PC wurde vom Team-Server abgemeldet";

fn http() -> Result<reqwest::Client, String> {
    http_with(Duration::from_secs(20))
}

pub(crate) fn http_with(timeout: Duration) -> Result<reqwest::Client, String> {
    http_builder().timeout(timeout).build().map_err(|e| e.to_string())
}

pub(crate) fn http_builder() -> reqwest::ClientBuilder {
    // reqwest prüft Zertifikate über den Windows-Speicher (auch interne CAs); Krypto wie beim Updater
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
}

// Nur https, außer für Tests auf diesem PC
fn server_url(s: &str) -> Result<String, String> {
    let url = url::Url::parse(s.trim()).map_err(|_| "Die Adresse ist ungültig")?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err("Der Team-Server braucht eine https://-Adresse".into());
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

// Der Server sagt der App, wo sie sich anmelden soll. Ein fremder Server darf sie nur zu Microsoft schicken, nie auf eine
// nachgebaute Seite. Für Tests auf diesem PC geht auch eine lokale Adresse, aber nur von einem lokalen Server
fn check_authority(server: &str, authority: &str) -> Result<(), String> {
    let parse = |s: &str| url::Url::parse(s).ok();
    let local = |u: &url::Url| matches!(u.host_str(), Some("localhost" | "127.0.0.1"));
    let url = parse(authority).ok_or("Der Team-Server nennt eine ungültige Anmeldeadresse")?;
    let microsoft = url.scheme() == "https"
        && matches!(url.host_str(), Some("login.microsoftonline.com" | "login.microsoftonline.us" | "login.partner.microsoftonline.cn"))
        && url.port().is_none()
        && url.username().is_empty();
    if microsoft || (url.scheme() == "http" && local(&url) && parse(server).is_some_and(|s| local(&s))) {
        return Ok(());
    }
    Err("Der Team-Server leitet zur Anmeldung nicht zu Microsoft. Aus Sicherheitsgründen wird nichts geöffnet. Prüfe die Adresse des Servers.".into())
}

// Adresse aus dem Namen des Installers: "Nexora-Setup--nexora.firma.local_p8443.exe" (server/download.js). Was Browser und
// Windows beim zweiten Herunterladen oder Kopieren anhängen, zum Beispiel " (1)", zählt nicht
fn preset(name: &str) -> Option<String> {
    const START: &str = "Nexora-Setup--";
    let name = name.trim();
    if !name.get(..START.len())?.eq_ignore_ascii_case(START) {
        return None;
    }
    let rest: String = name[START.len()..].chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')).collect();
    let rest = rest.to_ascii_lowercase();
    let rest = rest.strip_suffix(".exe").unwrap_or(&rest);
    let (host, port) = match rest.split_once("_p") {
        Some((host, port)) => (host, Some(port.parse::<u16>().ok().filter(|p| *p > 0)?)),
        None => (rest, None),
    };
    let edge = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric());
    if host.contains('_') || host.contains("..") || !edge(host.chars().next()) || !edge(host.chars().last()) {
        return None;
    }
    server_url(&port.map_or(format!("https://{host}"), |p| format!("https://{host}:{p}"))).ok()
}

// Nur ein Vorschlag für die Einstellung "team-server". Die App übernimmt ihn nur, wenn noch keine Adresse gespeichert ist
#[tauri::command]
pub fn team_preset() -> Option<String> {
    let file = std::env::current_exe().ok()?.parent()?.join("team-server.txt");
    preset(&std::fs::read_to_string(file).ok()?)
}

fn random(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    getrandom::fill(&mut b).expect("Zufallszahlen");
    URL_SAFE_NO_PAD.encode(b)
}

fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

pub(crate) mod dpapi {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};

    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(out.pbData as _)));
        v
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        unsafe {
            let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
            let mut out = CRYPT_INTEGER_BLOB::default();
            CryptProtectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out).map_err(|e| e.to_string())?;
            Ok(take(out))
        }
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        unsafe {
            let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
            let mut out = CRYPT_INTEGER_BLOB::default();
            CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out).map_err(|e| e.to_string())?;
            Ok(take(out))
        }
    }
}

fn saved_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("team.bin"))
}

fn read_file(file: &Path) -> Option<Saved> {
    serde_json::from_slice(&dpapi::unprotect(&fs::read(file).ok()?).ok()?).ok()
}

fn write_file(file: &Path, saved: &Saved) -> Result<(), String> {
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    fs::write(file, dpapi::protect(&serde_json::to_vec(saved).unwrap())?).map_err(|e| e.to_string())
}

fn load_file(file: &Path) -> Option<Saved> {
    let _lock = FILE.lock().unwrap();
    let mut saved = read_file(file)?;
    if saved.device.is_empty() {
        saved.device = random(24);
        // Lässt sie sich nicht speichern, lieber keine Kennung als bei jeder Anfrage eine neue
        if write_file(file, &saved).is_err() {
            saved.device.clear();
        }
    }
    Some(saved)
}

// Neuer Erneuerungs-Token, leer zum Beenden. Nur, solange dieselbe Anmeldung noch gilt
fn renew_file(file: &Path, device: &str, refresh: &str) -> Result<(), String> {
    let _lock = FILE.lock().unwrap();
    match read_file(file) {
        Some(saved) if saved.device == device && !saved.refresh.is_empty() => write_file(file, &Saved { refresh: refresh.to_string(), ..saved }),
        _ => Ok(()),
    }
}

fn load(app: &AppHandle) -> Option<Saved> {
    load_file(&saved_file(app).ok()?)
}

// Damit erkennt der Server diesen PC in der Geräteliste
fn identify(req: reqwest::RequestBuilder, device: &str) -> reqwest::RequestBuilder {
    if device.is_empty() {
        return req;
    }
    let name = std::env::var("COMPUTERNAME").unwrap_or_default();
    let name = url::form_urlencoded::byte_serialize(name.as_bytes()).collect::<String>().replace('+', "%20");
    req.header("x-nexora-device", device).header("x-nexora-name", name).header("x-nexora-version", env!("CARGO_PKG_VERSION"))
}

// login: Zugriffstoken und Kennung der Anmeldung
async fn get_json(http: &reqwest::Client, url: &str, login: Option<(&str, &str)>) -> Result<Value, String> {
    let mut req = http.get(url);
    if let Some((token, device)) = login {
        req = identify(req.bearer_auth(token), device);
    }
    let res = req.send().await.map_err(|e| format!("Server nicht erreichbar: {e}"))?;
    let status = res.status();
    let body: Value = res.json().await.map_err(|e| format!("Unerwartete Antwort vom Server: {e}"))?;
    if !status.is_success() {
        return Err(body["error"].as_str().unwrap_or("Server meldet einen Fehler").to_string());
    }
    Ok(body)
}

async fn token_request(http: &reqwest::Client, cfg: &Config, form: &[(&str, &str)]) -> Result<Value, String> {
    let res = http.post(format!("{}/oauth2/v2.0/token", cfg.authority)).form(form).send().await.map_err(|e| format!("Anmeldedienst nicht erreichbar: {e}"))?;
    let body: Value = res.json().await.map_err(|e| e.to_string())?;
    if body["access_token"].is_string() {
        return Ok(body);
    }
    Err(body["error_description"].as_str().or(body["error"].as_str()).unwrap_or("Anmeldung abgelehnt").lines().next().unwrap_or_default().to_string())
}

fn remember(team: &Team, device: &str, tokens: &Value) {
    let secs = tokens["expires_in"].as_u64().unwrap_or(3600).saturating_sub(60);
    let token = tokens["access_token"].as_str().unwrap_or_default().to_string();
    *team.0.lock().unwrap() = Some(Session { device: device.to_string(), token, until: Instant::now() + Duration::from_secs(secs) });
}

// Erste Zeile der Browser-Antwort: "GET /?code=…&state=… HTTP/1.1" → Code oder Fehlermeldung
fn parse_callback(line: &str, state: &str) -> Option<Result<String, String>> {
    let path = line.split_whitespace().nth(1)?;
    let url = url::Url::parse(&format!("http://localhost{path}")).ok()?;
    let get = |k: &str| url.query_pairs().find(|(n, _)| n == k).map(|(_, v)| v.into_owned());
    if let Some(err) = get("error") {
        return Some(Err(get("error_description").unwrap_or(err).lines().next().unwrap_or_default().to_string()));
    }
    let code = get("code")?;
    Some(if get("state").as_deref() == Some(state) { Ok(code) } else { Err("Anmeldung passt nicht zu dieser Anfrage".into()) })
}

// Wartet bis zu 5 Minuten auf die Weiterleitung aus dem Browser; andere Anfragen (favicon) bekommen 404
fn wait_for_code(listener: TcpListener, state: &str) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(300);
    while Instant::now() < deadline {
        let Ok((mut stream, _)) = listener.accept() else {
            std::thread::sleep(Duration::from_millis(100));
            continue;
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut line = String::new();
        let _ = BufReader::new(&stream).read_line(&mut line);
        let Some(result) = parse_callback(&line, state) else {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            continue;
        };
        let (title, text) = match &result {
            Ok(_) => ("Angemeldet", "Du kannst dieses Fenster schließen und zu Nexora zurückkehren.".to_string()),
            Err(e) => ("Anmeldung fehlgeschlagen", e.clone()),
        };
        let html = format!("<!doctype html><meta charset=utf-8><title>Nexora</title><body style=\"font-family:system-ui;padding:3rem\"><h2>{title}</h2><p>{}</p>", text.replace('<', "&lt;"));
        let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{html}", html.len()).as_bytes());
        return result;
    }
    Err("Keine Anmeldung innerhalb von 5 Minuten".into())
}

#[tauri::command]
pub async fn team_login(app: AppHandle, team: State<'_, Team>, server: String) -> Result<Value, String> {
    let server = server_url(&server)?;
    let http = http()?;
    // Ein anderer Dienst unter der Adresse antwortet mit 404 oder HTML: verständlich melden
    let other = |e: String| if e.starts_with("Server nicht erreichbar") { e } else { "Unter dieser Adresse läuft kein Nexora-Server".to_string() };
    let cfg: Config = serde_json::from_value(get_json(&http, &format!("{server}/api/config"), None).await.map_err(other)?).map_err(|_| "Unter dieser Adresse läuft kein Nexora-Server")?;
    check_authority(&server, &cfg.authority)?;
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let redirect = format!("http://localhost:{}", listener.local_addr().map_err(|e| e.to_string())?.port());
    let (verifier, state) = (random(32), random(16));
    let scope = format!("{} offline_access openid profile", cfg.scope);
    let url = url::Url::parse_with_params(
        &format!("{}/oauth2/v2.0/authorize", cfg.authority),
        &[
            ("client_id", cfg.client_id.as_str()),
            ("response_type", "code"),
            ("redirect_uri", &redirect),
            ("scope", &scope),
            ("code_challenge", &challenge(&verifier)),
            ("code_challenge_method", "S256"),
            ("state", &state),
        ],
    )
    .map_err(|e| e.to_string())?;
    // Tests: Adresse ins Protokoll statt Browser öffnen
    if std::env::var_os("NEXORA_NO_BROWSER").is_some() {
        eprintln!("NEXORA_LOGIN_URL {url}");
    } else {
        app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())?;
    }
    let code = tauri::async_runtime::spawn_blocking(move || wait_for_code(listener, &state)).await.map_err(|e| e.to_string())??;
    let tokens = token_request(
        &http,
        &cfg,
        &[("client_id", &cfg.client_id), ("grant_type", "authorization_code"), ("code", &code), ("redirect_uri", &redirect), ("code_verifier", &verifier), ("scope", &scope)],
    )
    .await?;
    let refresh = tokens["refresh_token"].as_str().ok_or("Entra hat keinen Erneuerungs-Token geschickt (offline_access fehlt?)")?.to_string();
    let saved = Saved { server: server.clone(), config: cfg, refresh, device: random(24) };
    {
        let _lock = FILE.lock().unwrap();
        write_file(&saved_file(&app)?, &saved)?;
    }
    remember(&team, &saved.device, &tokens);
    let me = get_json(&http, &format!("{server}/api/me"), Some((tokens["access_token"].as_str().unwrap_or_default(), &saved.device))).await?;
    Ok(json!({ "connected": true, "server": server, "user": me }))
}

// Gültiger Zugriffstoken: aus dem Speicher oder mit dem Erneuerungs-Token frisch geholt
async fn access_token(app: &AppHandle, team: &Team, http: &reqwest::Client) -> Result<(Saved, String), String> {
    let saved = load(app).ok_or("Nicht angemeldet")?;
    if saved.refresh.is_empty() {
        return Err(ENDED.into());
    }
    if let Some(s) = team.0.lock().unwrap().clone() {
        if s.device == saved.device && Instant::now() < s.until {
            return Ok((saved, s.token));
        }
    }
    let tokens = refresh(http, &saved).await?;
    // Entra tauscht den Erneuerungs-Token bei jeder Nutzung aus
    if let Some(r) = tokens["refresh_token"].as_str() {
        renew_file(&saved_file(app)?, &saved.device, r)?;
    }
    remember(team, &saved.device, &tokens);
    Ok((saved, tokens["access_token"].as_str().unwrap_or_default().to_string()))
}

async fn refresh(http: &reqwest::Client, saved: &Saved) -> Result<Value, String> {
    let scope = format!("{} offline_access openid profile", saved.config.scope);
    token_request(http, &saved.config, &[("client_id", &saved.config.client_id), ("grant_type", "refresh_token"), ("refresh_token", &saved.refresh), ("scope", &scope)]).await
}

#[tauri::command]
pub async fn team_status(app: AppHandle, team: State<'_, Team>) -> Result<Value, String> {
    let Some(saved) = load(&app) else { return Ok(json!({ "connected": false })) };
    let result = async { request(&app, team.inner(), reqwest::Method::GET, me_url, "/api/me", 20, None).await?.json::<Value>().await.map_err(offline) }.await;
    Ok(match result {
        Ok(me) => json!({ "connected": true, "server": saved.server, "user": me }),
        Err(e) => json!({ "connected": false, "server": saved.server, "error": e.message, "ended": e.code.as_deref() == Some("device_ended") }),
    })
}

#[tauri::command]
pub async fn team_logout(app: AppHandle, team: State<'_, Team>) -> Result<(), String> {
    let file = saved_file(&app)?;
    let (saved, session) = {
        let _lock = FILE.lock().unwrap();
        let saved = read_file(&file);
        if file.exists() {
            fs::remove_file(&file).map_err(|e| e.to_string())?;
        }
        (saved, team.0.lock().unwrap().take())
    };
    // Auch aus der Geräteliste nehmen. shortcut: ohne Verbindung bleibt der PC dort stehen, bis ihn jemand abmeldet
    if let Some(saved) = saved.filter(|s| !s.refresh.is_empty() && !s.device.is_empty()) {
        tauri::async_runtime::spawn(async move {
            let Ok(http) = http() else { return };
            let token = match session.filter(|s| s.device == saved.device && Instant::now() < s.until) {
                Some(s) => s.token,
                None => match refresh(&http, &saved).await {
                    Ok(tokens) => tokens["access_token"].as_str().unwrap_or_default().to_string(),
                    Err(_) => return,
                },
            };
            let _ = identify(http.delete(format!("{}/api/devices/{}", saved.server, saved.device)).bearer_auth(token), &saved.device).send().await;
        });
    }
    Ok(())
}

// ---------- Team-Notizbücher ----------

// offline: kein Server erreicht oder nicht angemeldet. status und code kommen vom Server
#[derive(Debug, Default, Serialize)]
pub struct Failure {
    message: String,
    status: Option<u16>,
    code: Option<String>,
    offline: bool,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure { message, ..Default::default() }
    }
}

fn offline(message: impl ToString) -> Failure {
    Failure { message: message.to_string(), offline: true, ..Default::default() }
}

// Zählt wie ohne Verbindung: der Abgleich ruht, Kopien und eigene Änderungen bleiben auf diesem PC
fn ended() -> Failure {
    Failure { code: Some("device_ended".into()), ..offline(ENDED) }
}

// Das Frontend erreicht mit dem Token nur diese Pfade des eigenen Servers
fn api_url(server: &str, path: &str) -> Result<url::Url, String> {
    let url = url::Url::parse(&format!("{server}{path}")).map_err(|_| "Ungültiger Pfad")?;
    let base = url::Url::parse(server).map_err(|_| "Die Adresse ist ungültig")?;
    let rest = url.path().strip_prefix(base.path().trim_end_matches('/')).unwrap_or_default();
    let allowed = ["/api/notebooks", "/api/people", "/api/devices", "/api/errors"].iter().any(|p| rest.strip_prefix(p).is_some_and(|r| r.is_empty() || r.starts_with('/')));
    if url.origin() != base.origin() || !path.starts_with('/') || !allowed {
        return Err("Ungültiger Pfad".into());
    }
    Ok(url)
}

// Eigene Abfrage des Kontos (team_status), nicht für das Frontend
fn me_url(server: &str, _: &str) -> Result<url::Url, String> {
    url::Url::parse(&format!("{server}/api/me")).map_err(|_| "Die Adresse ist ungültig".into())
}

async fn call(app: &AppHandle, team: &Team, method: reqwest::Method, path: &str, timeout: u64, body: Option<(&str, Vec<u8>)>) -> Result<reqwest::Response, Failure> {
    request(app, team, method, api_url, path, timeout, body).await
}

async fn request(
    app: &AppHandle, team: &Team, method: reqwest::Method, to: fn(&str, &str) -> Result<url::Url, String>, path: &str, timeout: u64, body: Option<(&str, Vec<u8>)>,
) -> Result<reqwest::Response, Failure> {
    let http = http_builder().connect_timeout(Duration::from_secs(10)).timeout(Duration::from_secs(timeout)).build().map_err(|e| e.to_string())?;
    let (saved, token) = access_token(app, team, &http).await.map_err(|e| if e == ENDED { ended() } else { offline(e) })?;
    let mut req = identify(http.request(method, to(&saved.server, path)?).bearer_auth(token), &saved.device);
    if let Some((kind, data)) = body {
        req = req.header("content-type", kind).body(data);
    }
    let res = req.send().await.map_err(|e| offline(if e.is_timeout() { "Der Team-Server antwortet nicht" } else { "Der Team-Server ist nicht erreichbar" }))?;
    if res.status().is_success() {
        return Ok(res);
    }
    let status = res.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        *team.0.lock().unwrap() = None; // beim nächsten Mal einen frischen Token holen
    }
    let body: Value = res.json().await.unwrap_or_default();
    if body["code"] == "device_ended" {
        renew_file(&saved_file(app)?, &saved.device, "")?;
        return Err(ended());
    }
    Err(Failure {
        message: body["error"].as_str().map(str::to_string).unwrap_or_else(|| format!("Der Server meldet Fehler {}", status.as_u16())),
        status: Some(status.as_u16()),
        code: body["code"].as_str().map(str::to_string),
        offline: false,
    })
}

// body und Antwort sind JSON-Text
#[tauri::command]
pub async fn team_request(app: AppHandle, team: State<'_, Team>, method: String, path: String, body: Option<String>) -> Result<String, Failure> {
    let method = match method.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "DELETE" => reqwest::Method::DELETE,
        _ => return Err("Ungültige Anfrage".to_string().into()),
    };
    let res = call(&app, team.inner(), method, &path, 120, body.map(|b| ("application/json", b.into_bytes()))).await?;
    res.text().await.map_err(|e| offline(format!("Verbindung abgebrochen: {e}")))
}

// "bilder/<uuid>.png" oder "anhaenge/<uuid>/<Name>" → voller Pfad im Datenordner, alles andere ist ein Fehler
fn team_path(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    if let Some(name) = path.strip_prefix("bilder/").filter(|n| crate::files::valid_image_name(n)) {
        return Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("bilder").join(name));
    }
    crate::attach::resolve(app, path.strip_prefix("anhaenge/").ok_or("Ungültiger Dateipfad")?)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn file_hash(file: &Path) -> Result<String, String> {
    let mut digest = Sha256::new();
    std::io::copy(&mut fs::File::open(file).map_err(|e| e.to_string())?, &mut digest).map_err(|e| e.to_string())?;
    Ok(hex(&digest.finalize()))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FileState {
    hash: String,
    size: u64,
    mtime: u64,
}

// known: letzter bekannter Stand; sind Größe und Änderungszeit gleich, wird nicht neu gelesen
fn file_state(file: &Path, known: Option<&FileState>) -> Result<Option<FileState>, String> {
    let meta = match fs::metadata(file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
    };
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |d| d.as_millis() as u64);
    let hash = match known {
        Some(k) if k.size == meta.len() && k.mtime == mtime => k.hash.clone(),
        _ => file_hash(file)?,
    };
    Ok(Some(FileState { hash, size: meta.len(), mtime }))
}

#[tauri::command(async)]
pub fn team_file_stat(app: AppHandle, path: String, known: Option<FileState>) -> Result<Option<FileState>, Failure> {
    Ok(file_state(&team_path(&app, &path)?, known.as_ref())?)
}

fn file_api(id: &str, path: &str, base: Option<&str>) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query.append_pair("path", path);
    if let Some(b) = base {
        query.append_pair("base", b);
    }
    format!("/api/notebooks/{id}/files?{}", query.finish())
}

// base: Fassung auf dem Server, die hier bekannt ist.
// shortcut: die Datei (höchstens 200 MB) wird zum Hochladen ganz gelesen, Streamen lohnt erst bei größeren
#[tauri::command]
pub async fn team_file_upload(app: AppHandle, team: State<'_, Team>, id: String, path: String, base: Option<String>) -> Result<Value, Failure> {
    let file = team_path(&app, &path)?;
    let data = tauri::async_runtime::spawn_blocking(move || fs::read(file)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
    let res = call(&app, team.inner(), reqwest::Method::PUT, &file_api(&id, &path, base.as_deref()), 900, Some(("application/octet-stream", data))).await?;
    res.json().await.map_err(offline)
}

// Erst vollständig und geprüft an ihren Platz, und nur, wenn dort noch die erwartete Fassung liegt (replace, null = keine)
#[tauri::command]
pub async fn team_file_download(app: AppHandle, team: State<'_, Team>, id: String, path: String, hash: String, replace: Option<String>) -> Result<FileState, Failure> {
    let file = team_path(&app, &path)?;
    let part = app.path().app_config_dir().map_err(|e| e.to_string())?.join("team-download.tmp");
    let mut res = call(&app, team.inner(), reqwest::Method::GET, &file_api(&id, &path, None), 900, None).await?;
    let result: Result<FileState, Failure> = async {
        let mut out = fs::File::create(&part).map_err(|e| e.to_string())?;
        let mut digest = Sha256::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| offline(format!("Verbindung abgebrochen: {e}")))? {
            digest.update(&chunk);
            out.write_all(&chunk).map_err(|e| e.to_string())?;
        }
        out.sync_all().map_err(|e| e.to_string())?;
        drop(out);
        if hex(&digest.finalize()) != hash {
            return Err("Die Datei kam nicht vollständig an oder wurde gerade geändert".to_string().into());
        }
        if file_state(&file, None)?.map(|s| s.hash) != replace {
            return Err("Die Datei wurde hier gerade geändert".to_string().into());
        }
        fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::rename(&part, &file).map_err(|e| format!("Die Datei lässt sich nicht ersetzen (vielleicht ist sie gerade geöffnet): {e}"))?;
        Ok(file_state(&file, None)?.ok_or_else(|| "Die Datei fehlt".to_string())?)
    }
    .await;
    let _ = fs::remove_file(&part);
    result
}

// Eigene Fassung einer geänderten Datei an einem neuen Platz sichern; überschreibt nie
#[tauri::command(async)]
pub fn team_file_copy(app: AppHandle, from: String, to: String) -> Result<(), Failure> {
    let (from, to) = (team_path(&app, &from)?, team_path(&app, &to)?);
    let mut source = fs::File::open(from).map_err(|e| e.to_string())?;
    fs::create_dir_all(to.parent().unwrap()).map_err(|e| e.to_string())?;
    let mut out = fs::File::create_new(&to).map_err(|e| e.to_string())?;
    std::io::copy(&mut source, &mut out).map_err(|e| e.to_string())?;
    Ok(())
}

// Nach Entzug des Zugriffs; welche Dateien sonst nirgends vorkommen, prüft teamsync.js
#[tauri::command]
pub fn team_file_remove(app: AppHandle, path: String) -> Result<(), Failure> {
    let file = team_path(&app, &path)?;
    fs::remove_file(&file).map_err(|e| e.to_string())?;
    if path.starts_with("anhaenge/") {
        let _ = fs::remove_dir(file.parent().unwrap()); // nur wenn leer
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn beendete_anmeldung_kommt_nicht_zurueck() {
        let dir = std::env::temp_dir().join(format!("nexora-team-{}", random(8)));
        let file = dir.join("team.bin");
        let config = Config { tenant: "t".into(), client_id: "c".into(), authority: "a".into(), scope: "s".into() };
        // Anmeldung von vor 0.63.0: bekommt einmal eine Kennung, die bleibt
        fs::create_dir_all(&dir).unwrap();
        let old = json!({ "server": "https://nexora.firma.local", "config": config, "refresh": "eins" });
        fs::write(&file, dpapi::protect(&serde_json::to_vec(&old).unwrap()).unwrap()).unwrap();
        let first = load_file(&file).unwrap();
        assert_eq!((first.device.len(), first.refresh.as_str()), (32, "eins"));
        assert_eq!(load_file(&file).unwrap().device, first.device);
        renew_file(&file, &first.device, "zwei").unwrap();
        assert_eq!(load_file(&file).unwrap().refresh, "zwei");
        // Vom Server abgemeldet: eine noch laufende Erneuerung ändert nichts mehr
        renew_file(&file, &first.device, "").unwrap();
        renew_file(&file, &first.device, "drei").unwrap();
        let ended = load_file(&file).unwrap();
        assert_eq!((ended.refresh.as_str(), ended.server.as_str()), ("", "https://nexora.firma.local"));
        // Neu angemeldet: die alte Anmeldung kann die neue weder ändern noch beenden
        write_file(&file, &Saved { refresh: "neu".into(), device: random(24), ..ended }).unwrap();
        renew_file(&file, &first.device, "vier").unwrap();
        renew_file(&file, &first.device, "").unwrap();
        assert_eq!(load_file(&file).unwrap().refresh, "neu");
        // Selbst abgemeldet: nichts legt die Datei wieder an
        fs::remove_file(&file).unwrap();
        renew_file(&file, &first.device, "fuenf").unwrap();
        assert!(!file.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pkce_nach_rfc_7636() {
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        assert_ne!(random(32), random(32));
    }

    #[test]
    fn adressen() {
        assert_eq!(server_url("https://nexora.firma.local/").unwrap(), "https://nexora.firma.local");
        assert!(server_url("http://nexora.firma.local").is_err());
        assert!(server_url("http://localhost:8093").is_ok());
        assert!(server_url("kein url").is_err());
    }

    #[test]
    fn anmeldung_nur_bei_microsoft() {
        let server = "https://nexora.firma.local";
        for ok in ["https://login.microsoftonline.com/t", "https://login.microsoftonline.us/t", "https://login.partner.microsoftonline.cn/t"] {
            assert!(check_authority(server, ok).is_ok(), "{ok}");
        }
        for bad in [
            "https://login.microsoftonline.com.boese.example/t", "https://boese.example/login.microsoftonline.com", "https://login.microsoftonline.com@boese.example/t",
            "https://x@login.microsoftonline.com/t", "https://login.microsoftonline.com:8443/t", "http://login.microsoftonline.com/t",
            "file://boese/x", "javascript:alert(1)", "http://localhost:1234", "http://127.0.0.1:1234", "",
        ] {
            assert!(check_authority(server, bad).is_err(), "{bad}");
        }
        assert!(check_authority("http://127.0.0.1:8093", "http://127.0.0.1:8094").is_ok());
        assert!(check_authority("http://127.0.0.1:8093", "https://boese.example").is_err());
    }

    #[test]
    fn adresse_aus_dem_namen_des_installers() {
        let host = Some("https://nexora.firma.local".to_string());
        for name in [
            "Nexora-Setup--nexora.firma.local.exe", "nexora-setup--NEXORA.firma.local.EXE", "Nexora-Setup--nexora.firma.local (1).exe",
            "Nexora-Setup--nexora.firma.local(2).exe", "Nexora-Setup--nexora.firma.local - Kopie.exe", "Nexora-Setup--nexora.firma.local.exe\r\n",
        ] {
            assert_eq!(preset(name), host, "{name}");
        }
        assert_eq!(preset("Nexora-Setup--nexora.firma.local_p8443 (1).exe").as_deref(), Some("https://nexora.firma.local:8443"));
        assert_eq!(preset("Nexora-Setup--xn--bcher-kva.example.test.exe").as_deref(), Some("https://xn--bcher-kva.example.test"));
        for name in [
            "", "Nexora-Setup.exe", "Nexora_0.61.0_x64-setup.exe", "Nexora-Setup--.exe", "Nexora-Setup-- x.exe", "Nexora-Setup--@boese.example.exe",
            "Nexora-Setup--a..b.exe", "Nexora-Setup---a.exe", "Nexora-Setup--a_b.exe", "Nexora-Setup--a_p0.exe", "Nexora-Setup--a_p99999.exe",
            "Nexora-Setup--a_px.exe", "Nexora-Setup-ä",
        ] {
            assert_eq!(preset(name), None, "{name}");
        }
    }

    #[test]
    fn nur_erlaubte_pfade_am_eigenen_server() {
        let ok = |p| api_url("https://nexora.firma.local", p).map(|u| u.to_string());
        assert_eq!(ok("/api/notebooks/nb-1/changes?since=0").unwrap(), "https://nexora.firma.local/api/notebooks/nb-1/changes?since=0");
        assert!(ok("/api/notebooks").is_ok() && ok("/api/people").is_ok() && ok("/api/devices/abc").is_ok());
        assert!(api_url("https://firma.local/nexora", "/api/people").is_ok());
        for p in ["/api/admin/users", "/api/notebooks/../admin/users", "/api/notebooks/%2e%2e/admin/users", "/api/notebooksx", "@boese.test/api/notebooks", ".boese.test/api/notebooks", "/api/me", "//api/notebooks"] {
            assert!(ok(p).is_err(), "{p}");
        }
        assert_eq!(file_api("nb-1", "anhaenge/x/Plan & Übersicht.xlsx", Some("abc")), "/api/notebooks/nb-1/files?path=anhaenge%2Fx%2FPlan+%26+%C3%9Cbersicht.xlsx&base=abc");
    }

    #[test]
    fn dateistand() {
        let file = std::env::temp_dir().join(format!("nexora-team-{}.txt", random(8)));
        assert_eq!(file_state(&file, None).unwrap(), None);
        fs::write(&file, "abc").unwrap();
        let s = file_state(&file, None).unwrap().unwrap();
        assert_eq!(s.hash, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        // Gleiche Größe und Zeit: der bekannte Wert gilt ohne neues Lesen, sonst wird neu gerechnet
        let known = FileState { hash: "bekannt".into(), ..s.clone() };
        assert_eq!(file_state(&file, Some(&known)).unwrap().unwrap().hash, "bekannt");
        assert_eq!(file_state(&file, Some(&FileState { size: 9, ..known })).unwrap().unwrap(), s);
        fs::remove_file(&file).unwrap();
    }

    #[test]
    fn rueckmeldung_aus_dem_browser() {
        assert_eq!(parse_callback("GET /?code=abc&state=s1 HTTP/1.1", "s1"), Some(Ok("abc".into())));
        assert!(parse_callback("GET /?code=abc&state=falsch HTTP/1.1", "s1").unwrap().is_err());
        assert_eq!(parse_callback("GET /?error=access_denied&error_description=Nein%0Amehr HTTP/1.1", "s1"), Some(Err("Nein".into())));
        assert_eq!(parse_callback("GET /favicon.ico HTTP/1.1", "s1"), None);
    }

    #[test]
    fn dpapi_hin_und_zurueck() {
        let secret = b"refresh-token-test";
        let enc = dpapi::protect(secret).unwrap();
        assert_ne!(enc.as_slice(), secret);
        assert_eq!(dpapi::unprotect(&enc).unwrap(), secret);
    }
}
