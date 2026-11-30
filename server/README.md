# Nexora-Server

Gemeinsamer Server für das Team. Stand 0.56.0: Anmeldung mit Microsoft, Weboberfläche zum Verwalten von Benutzern, Rollen und Einladungen, Mailversand, Sicherung und Protokoll. Team-Notizbücher und Freigaben folgen im nächsten Schritt. Private Notizen bleiben immer auf dem eigenen PC.

Ein Container ohne eigene Datenbank daneben. Alle Daten liegen im Volume `/data`.

## 1. App-Registrierung in Microsoft Entra

Im Entra Admin Center unter **App-Registrierungen → Neue Registrierung**:

1. **Name:** `Nexora`. **Unterstützte Kontotypen:** nur Konten in diesem Organisationsverzeichnis.
2. **Authentifizierung → Plattform hinzufügen**, beide werden gebraucht:
   - **Mobile und Desktopanwendungen** mit der Umleitungs-URI `http://localhost` für die Desktop-App. (Sie nimmt die Antwort auf einem freien Port von `localhost` entgegen; Entra erlaubt dafür jeden Port.)
   - **Single-Page-Webanwendung** mit der Adresse des Servers für die Weboberfläche, **mit Schrägstrich am Ende**: `https://nexora.firma.local/`. Nicht „Web“ wählen, sonst scheitert die Anmeldung. Die Häkchen für implizite Genehmigung bleiben aus.
3. **Eine API verfügbar machen:** Anwendungs-ID-URI festlegen (Vorschlag `api://<Client-ID>` übernehmen), dann **Bereich hinzufügen**: Name `access_as_user`, Zustimmung durch **Administratoren und Benutzer**, Anzeigename z. B. „Nexora verwenden“.
4. **API-Berechtigungen → Berechtigung hinzufügen → Meine APIs → Nexora → Delegiert → `access_as_user`**, danach **Administratorzustimmung erteilen**.
5. **Tokenkonfiguration → Gruppenanspruch hinzufügen:** Sicherheitsgruppen, für das **Zugriffstoken** z. B. `sAMAccountName` (bei aus dem AD synchronisierten Gruppen). Wird mit den Team-Notizbüchern für Rechte nach Gruppen gebraucht.
6. Empfohlen: **Unternehmensanwendungen → Nexora → Eigenschaften → Zuweisung erforderlich: Ja**, dann unter **Benutzer und Gruppen** nur die zuweisen, die Nexora nutzen sollen. Eine Einladung in Nexora ersetzt diese Zuweisung nicht. Gäste müssen vorher als Gast in Entra angelegt sein.

Aus der **Übersicht** der App-Registrierung braucht der Server die **Anwendungs-ID (Client-ID)** und die **Verzeichnis-ID (Mandant)**, dazu unter **Benutzer** die **Objekt-ID** des ersten Administrators. Einen geheimen Clientschlüssel gibt es nicht.

## 2. Name, Proxy und Firewall

- DNS-Eintrag für den Server, z. B. `nexora.firma.local`, auf den Docker-Host.
- Proxy-Host im Reverse Proxy (z. B. Nginx Proxy Manager) auf `http://<Docker-Host>:8092` mit HTTPS-Zertifikat. Die Browser müssen dem Zertifikat vertrauen. **WebSocket-Unterstützung einschalten** (für das gemeinsame Bearbeiten in einem späteren Schritt).
- Der Docker-Host lädt das Image von `ghcr.io` und `pkg-containers.githubusercontent.com`.
- Der Container und die Browser brauchen `login.microsoftonline.com`.
- Prüft eine Firewall HTTPS mit eigenem Zertifikat oder hat der Mailserver ein internes, muss der Container dieser Zertifizierungsstelle vertrauen: PEM-Datei einbinden (`- ./firmen-ca.pem:/certs/firmen-ca.pem:ro` unter `volumes`) und in der `.env` `NODE_EXTRA_CA_CERTS=/certs/firmen-ca.pem` setzen.

## 3. Container in Arcane

1. Neues Projekt, `compose.yaml` aus diesem Ordner einfügen.
2. `.env` aus `.env.example` anlegen und ausfüllen.
3. Projekt starten. Arcane lädt das fertige Image, gebaut wird nichts.
4. Prüfen: `https://nexora.firma.local/health` zeigt `{"ok":true,"version":"…"}`.
5. `https://nexora.firma.local` öffnen und mit dem Konto aus `NEXORA_ADMIN_IDS` anmelden. Dieses Konto ist der erste Administrator.

| Variable | Pflicht | Bedeutung |
|---|---|---|
| `NEXORA_TENANT_ID`, `NEXORA_CLIENT_ID` | ja | aus der App-Registrierung |
| `NEXORA_PUBLIC_URL` | für Einladungen | `https://`-Adresse ohne Unterordner, steht in den Links |
| `NEXORA_ADMIN_IDS` | für den Start | Objekt-IDs; wirken nur, solange es keinen aktiven Administrator gibt |
| `NEXORA_SECRET_KEY` | für ein SMTP-Passwort | mindestens 32 zufällige Zeichen |
| `APP_PORT`, `NEXORA_VERSION`, `TZ` | nein | Port auf dem Host (8092), Image-Version (`latest`), Zeitzone (`Europe/Berlin`) |

**Update:** Image neu laden (Pull) und das Projekt neu bereitstellen. Mit fester `NEXORA_VERSION` vorher die Nummer ändern. Ändert eine neue Version die Datenbank, legt der Server vorher von selbst eine Sicherung `vor-migration-…` an. Zurück auf eine ältere Version geht nur mit dieser Sicherung.

**Umstieg von der `compose.yaml` bis 0.55.0** (Arcane hat das Image selbst gebaut): Die in Arcane gespeicherte Datei ist eine Kopie. Ersetze sie durch die neue und ergänze die neuen Variablen in der `.env`. Projektname, Port und Volume lässt du gleich, dann bleiben die Daten erhalten. Wer schon angemeldet war, behält den Zugang als Mitglied.

## 4. Verwalten

Alles Weitere stellst du in der Weboberfläche ein. Es gilt sofort und übersteht Neustart und Update.

- **Benutzer:** Rolle ändern, sperren, einladen. Eine Sperre gilt sofort, auch für laufende Anmeldungen. Den letzten aktiven Administrator kann niemand herabstufen oder sperren.
- **Einladungen:** Der Link gilt einmal und standardmäßig 7 Tage. Gespeichert ist nur ein Prüfwert, darum zeigt Nexora den Link nur einmal an. „Erneut senden“ erzeugt einen neuen, der alte gilt dann nicht mehr. Meldet sich ein anderes Konto an als das eingeladene (Alias, Gast, weitergeleiteter Link), muss ein Administrator bestätigen.
- **Einstellungen → Zugang:** nur Eingeladene (Standard) oder alle, die sich bei der Entra-App anmelden dürfen.
- **Einstellungen → E-Mail:** SMTP mit STARTTLS, TLS oder ohne Verschlüsselung. Ohne Verschlüsselung nimmt Nexora keine Anmeldedaten an. Änderst du Server, Port, Verschlüsselung oder Benutzername, musst du das Passwort neu eingeben.
- **Einstellungen → Sicherung:** Uhrzeit, Anzahl, an oder aus, „Jetzt sichern“ (Standard: 02:00 Uhr, 14 Stück).
- **Protokoll:** wer wann was geändert hat, ohne Passwörter und Links.

### Sicherung zurückspielen

Die Sicherungen liegen im Volume unter `/data/backups`. Kopiere sie regelmäßig auf ein anderes System und bewahre `NEXORA_SECRET_KEY` getrennt davon auf.

1. Container stoppen.
2. Im Volume `nexora-server.db`, `nexora-server.db-wal` und `nexora-server.db-shm` in einen anderen Ordner verschieben.
3. Die gewünschte Sicherung als `nexora-server.db` zurückkopieren. Die Datei muss dem Benutzer mit der ID 1000 gehören.
4. Container starten und `/health` prüfen.

## 5. In der Desktop-App verbinden

**Einstellungen → Team-Server:** Adresse eintragen (`https://nexora.firma.local`), **Anmelden**. Der Browser öffnet die Microsoft-Anmeldung; danach zeigt Nexora „Angemeldet als …“. Die Anmeldung bleibt gespeichert, verschlüsselt mit Windows (DPAPI, nur für den eigenen Benutzer).

## Image

GitHub Actions (`.github/workflows/server-image.yml`) testet den Server, baut das Image, startet es zur Probe und lädt es bei jedem Release als `ghcr.io/yourshika/nexora-server` mit Versionsnummer und `latest` hoch (linux/amd64). Nach dem ersten Hochladen muss das Paket auf GitHub **einmal auf öffentlich** gestellt sein: GitHub-Profil → **Packages** → `nexora-server` → **Package settings** → **Change visibility**. Sonst braucht Arcane Zugangsdaten für `ghcr.io`.

## Entwickeln

Im Wurzelordner des Repos:

```bash
npm install
npm test --workspace=nexora-server
npm run build:web
```

Server lokal starten (Port 8080, mit der gebauten Weboberfläche): in `server/` mit `NEXORA_TENANT_ID=… NEXORA_CLIENT_ID=… DATA_DIR=./data npm start`. Aufbau: `access.js` Konten, Rollen und Einladungen; `settings.js` Einstellungen mit Standardwerten; `mail.js`, `backup.js`, `crypt.js`, `db.js`; `app.js` die API; `web/` die Oberfläche mit den Farben aus `src/tokens.css`.
