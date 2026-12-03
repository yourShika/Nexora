# Nexora-Server

Gemeinsamer Server für das Team. Stand 0.64.0: Anmeldung mit Microsoft, Geräteliste, Übersicht und Fehlerliste, Team-Notizbücher mit Rechten, Bildern, Anhängen, gemeinsamem Schreiben und Zuweisen, Weboberfläche für Benutzer, Rollen, Einladungen und Rechte, Mailversand, Sicherung und Protokoll. Private Notizen bleiben immer auf dem eigenen PC.

Ein Container ohne eigene Datenbank daneben. Alle Daten liegen im Volume `/data`.

## 1. App-Registrierung in Microsoft Entra

Im Entra Admin Center unter **App-Registrierungen → Neue Registrierung**:

1. **Name:** `Nexora`. **Unterstützte Kontotypen:** nur Konten in diesem Organisationsverzeichnis.
2. **Authentifizierung → Plattform hinzufügen**, beide werden gebraucht:
   - **Mobile und Desktopanwendungen** mit der Umleitungs-URI `http://localhost` für die Desktop-App. (Sie nimmt die Antwort auf einem freien Port von `localhost` entgegen; Entra erlaubt dafür jeden Port.)
   - **Single-Page-Webanwendung** mit der Adresse des Servers für die Weboberfläche, **mit Schrägstrich am Ende**: `https://nexora.firma.local/`. Nicht „Web“ wählen, sonst scheitert die Anmeldung. Die Häkchen für implizite Genehmigung bleiben aus.
3. **Eine API verfügbar machen:** Anwendungs-ID-URI festlegen (Vorschlag `api://<Client-ID>` übernehmen), dann **Bereich hinzufügen**: Name `access_as_user`, Zustimmung durch **Administratoren und Benutzer**, Anzeigename z. B. „Nexora verwenden“.
4. **API-Berechtigungen → Berechtigung hinzufügen → Meine APIs → Nexora → Delegiert → `access_as_user`**, danach **Administratorzustimmung erteilen**.
5. **Tokenkonfiguration → Gruppenanspruch hinzufügen:** Sicherheitsgruppen, für das **Zugriffstoken** z. B. `sAMAccountName` (bei aus dem AD synchronisierten Gruppen). Damit lassen sich Notizbücher für Gruppen freigeben. Ist jemand in mehr als 200 Gruppen, schreibt Entra keine Gruppen mehr in den Token. Dann **Der Anwendung zugewiesene Gruppen** wählen.
6. Empfohlen: **Unternehmensanwendungen → Nexora → Eigenschaften → Zuweisung erforderlich: Ja**, dann unter **Benutzer und Gruppen** nur die zuweisen, die Nexora nutzen sollen. Eine Einladung in Nexora ersetzt diese Zuweisung nicht. Gäste müssen vorher als Gast in Entra angelegt sein.

Aus der **Übersicht** der App-Registrierung braucht der Server die **Anwendungs-ID (Client-ID)** und die **Verzeichnis-ID (Mandant)**, dazu unter **Benutzer** die **Objekt-ID** des ersten Administrators. Einen geheimen Clientschlüssel gibt es nicht.

## 2. Name, Proxy und Firewall

- DNS-Eintrag für den Server, z. B. `nexora.firma.local`, auf den Docker-Host.
- Proxy-Host im Reverse Proxy (z. B. Nginx Proxy Manager) auf `http://<Docker-Host>:8092` mit HTTPS-Zertifikat. Die Browser müssen dem Zertifikat vertrauen. WebSocket wird nicht gebraucht. Anfragen bleiben bis zu 25 Sekunden offen. Der Proxy muss das zulassen, 60 Sekunden sind üblich (`proxy_read_timeout`). Der Proxy muss Uploads bis 200 MB zulassen (bei reinem Nginx `client_max_body_size 200m;`), sonst kommen große Anhänge nicht an.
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
| `NEXORA_PUBLIC_URL` | für Einladungen | `https://`-Adresse ohne Unterordner, steht in den Links und im Namen des Installers |
| `NEXORA_ADMIN_IDS` | für den Start | Objekt-IDs; wirken nur, solange es keinen aktiven Administrator gibt |
| `NEXORA_SECRET_KEY` | für ein SMTP-Passwort | mindestens 32 zufällige Zeichen |
| `APP_PORT`, `NEXORA_VERSION`, `TZ` | nein | Port auf dem Host (8092), Image-Version (`latest`), Zeitzone (`Europe/Berlin`) |

**Update:** Image neu laden (Pull) und das Projekt neu bereitstellen. Mit fester `NEXORA_VERSION` vorher die Nummer ändern. Ändert eine neue Version die Datenbank, legt der Server vorher von selbst eine Sicherung `vor-migration-…` an. Zurück auf eine ältere Version geht nur mit dieser Sicherung.

**Umstieg von der `compose.yaml` bis 0.55.0** (Arcane hat das Image selbst gebaut): Die in Arcane gespeicherte Datei ist eine Kopie. Ersetze sie durch die neue und ergänze die neuen Variablen in der `.env`. Projektname, Port und Volume lässt du gleich, dann bleiben die Daten erhalten. Wer schon angemeldet war, behält den Zugang als Mitglied.

## 4. Verwalten

Alles Weitere stellst du in der Weboberfläche ein. Es gilt sofort und übersteht Neustart und Update.

- **Übersicht** (ab 0.63.0): Startseite für Administratoren. Oben stehen Hinweise, zum Beispiel zu fehlgeschlagenen oder alten Sicherungen, weniger als 2 GB freiem Speicher, wartenden Einladungen und veralteten Nexora-Versionen. Darunter steht der Stand des Servers. Bilder und Anhänge sind bei den Größen nicht mitgezählt.
- **Geräte** (ab 0.63.0): Unter **Benutzer** siehst du die angemeldeten PCs und kannst sie abmelden, in der App jede Person ihre eigenen. Der PC muss sich danach neu anmelden. **Kopien und nicht übertragene Änderungen bleiben dort.** Gespeichert werden PC-Name, Version, erste und letzte Aktivität, keine IP-Adresse. Nach dem Abmelden löscht der Server Name und Version aus der Geräteliste. Kennung und Zeiten bleiben, damit sie nicht wieder gilt. Der PC-Name bleibt im Protokoll. Frag bei Bedarf euren Datenschutz oder Betriebsrat. Apps vor 0.63.0 erscheinen nicht. **Das Abmelden schützt nicht vor einer manipulierten App. Bei Verlust oder Missbrauch sperrst du das Konto.** Die Sperre verhindert den Zugriff auf den Server, löscht aber keine Kopien vom PC.
- **Benutzer:** Rolle ändern, sperren, einladen. Eine Sperre gilt sofort, auch für laufende Anmeldungen. Den letzten aktiven Administrator kann niemand herabstufen oder sperren.
- **Einladungen:** Der Link gilt einmal und standardmäßig 7 Tage. Gespeichert ist nur ein Prüfwert, darum zeigt Nexora den Link nur einmal an. „Erneut senden“ erzeugt einen neuen, der alte gilt dann nicht mehr. Wer als **Mitglied** eingeladen ist, braucht nur die Desktop-App: Meldet sich die Person mit der eingeladenen Adresse an, gilt die Einladung ohne den Link. Dafür zählt der Anmeldename aus Entra (`preferred_username`, ersatzweise `upn`). **Administratoren** müssen den Link im Browser öffnen. Dort nehmen auch alle mit einer anderen Adresse an (Alias, Gast, weitergeleiteter Link). Passt ihre Adresse nicht zur Einladung, muss ein Administrator bestätigen.
- **Einstellungen → Zugang:** nur Eingeladene (Standard) oder alle, die sich bei der Entra-App anmelden dürfen.
- **Einstellungen → E-Mail:** SMTP mit STARTTLS, TLS oder ohne Verschlüsselung. Ohne Verschlüsselung nimmt Nexora keine Anmeldedaten an. Änderst du Server, Port, Verschlüsselung oder Benutzername, musst du das Passwort neu eingeben.
- **Einstellungen → Sicherung:** Uhrzeit, Anzahl, an oder aus, „Jetzt sichern“ (Standard: 02:00 Uhr, 14 Stück).
- **Notizbücher:** alle sehen ihre eigenen und die mit ihnen geteilten Notizbücher. Wer ein Notizbuch verwalten darf, vergibt die Rechte für Personen und für eigene Entra-Gruppen. Administratoren sehen zusätzlich Name, Inhaber und Rechte aller Team-Notizbücher und können den Inhaber wechseln. Inhalte sehen sie nur mit eigenem Recht.
- **Protokoll:** wer wann was geändert hat, ohne Passwörter, Links und Inhalte. Ab 0.64.0 auch neue Geräte (Person und PC-Name), mit Zeitraum und CSV-Export (höchstens 50.000 Einträge). Der Export steht im Protokoll.
- **Fehler** (ab 0.64.0): technische Fehler des Servers und, wenn eingeschaltet, der Apps. Gespeichert sind Bereich, Fehlerart, Code, Programmstelle, Version, Anzahl und Zeiten, ohne Inhalte, Personen und Geräte. Gleiche Fehler sind zusammengefasst, je Quelle bleiben höchstens 500 verschiedene. Einzelheiten zu Serverfehlern stehen weiter in der Ausgabe des Containers. **Sie ist nicht bereinigt und kann Inhalte, Namen oder Pfade enthalten.** Begrenze deshalb den Zugriff darauf.
- **Einstellungen → Protokolle** (ab 0.64.0):
  - **Protokoll aufbewahren:** Standard ist unbegrenzt (0), sonst 30 bis 3650 Tage. Vor dem ersten Löschen zeigt Nexora die Anzahl und fragt nach. Danach löscht der Server stündlich, was zu alt ist, und hält das im Protokoll fest. Ältere Einträge bleiben in vorhandenen Sicherungen.
  - **Fehler aufbewahren:** Standard sind 30 Tage seit dem letzten Auftreten. Sie werden ohne Rückfrage gelöscht.
  - **Technische Fehler aus den Apps sammeln:** Standard ist **aus**. Gilt für Apps ab 0.64.0. Die App fragt vor jedem Senden, ob es an ist, und sendet nur Fehler seit dem Einschalten. Wie jede Anfrage ist auch der Versand angemeldet, Person und Gerät werden zu den Fehlern aber nicht gespeichert. Protokolle deines Reverse-Proxys können weitere Angaben enthalten. Frag bei Bedarf euren Datenschutz oder Betriebsrat.

### Nexora verteilen

`https://nexora.firma.local/app` bietet den Windows-Installer passend zur Version des Servers an, ohne Anmeldung. Dieselbe Anleitung steht auf der Einladungsseite für Mitglieder. Bei **Alle, die Entra zulässt** genügt diese Adresse, eine Einladung ist nicht nötig.

- Der Installer liegt im Image. Für den Download brauchen weder Server noch PCs Zugriff auf GitHub. App-Updates kommen weiter von dort.
- Er ist Byte für Byte derselbe wie auf GitHub. Beim Bau des Images werden seine Signatur und sein signierter Dateiname geprüft. Die SHA-256-Prüfsumme steht auf der Seite.
- Die Adresse aus `NEXORA_PUBLIC_URL` steht nur im Dateinamen, zum Beispiel `Nexora-Setup--nexora.firma.local.exe`. Die App trägt sie ein, wenn noch keine gespeichert ist. Anmelden muss man sich immer selbst. Wird die Datei umbenannt, fehlt die Adresse. Ein Zusatz wie `(1)` schadet nicht.
- Der Installer hat **keine Windows-Signatur**. Windows kann beim Start warnen (SmartScreen). Sperrt eure Richtlinie solche Dateien, muss die IT ihn freigeben.
- Die `.msi` auf GitHub (z. B. für Intune oder Gruppenrichtlinien) bringt keine Adresse mit.
- Selbst gebaute Images enthalten keinen Installer. Soll er dabei sein, vor dem Bau `Nexora_<Version>_x64-setup.exe` nach `server/download/` legen. Sonst verweist die Seite auf GitHub.

### Rechte an Notizbüchern

Es gilt das höchste Recht aus der eigenen Freigabe und den Entra-Gruppen. Der Server prüft es bei jedem Aufruf.

| Recht | Darf |
|---|---|
| Lesen | alles im Notizbuch sehen |
| Bearbeiten | dazu Inhalte, Kommentare und Dateien ändern und eigene Kommentare löschen |
| Verwalten | dazu Rechte vergeben und fremde Kommentare löschen |
| Inhaber | dazu das Notizbuch übertragen und das Teilen beenden (in der Desktop-App) |

Verliert jemand den Zugriff, entfernt die Desktop-App ihre Kopie beim nächsten Kontakt. Eigene Änderungen, die noch nicht übertragen sind, bleiben dort als privates Notizbuch. Ältere lokale Sicherungen können den Inhalt noch enthalten. Bei Fehlern, einem anderen Server oder einem anderen Konto ruht der Abgleich nur, die App löscht dann nichts.

### Zuweisen

In Team-Listen stehen bei „Zuständig“ alle aktiven Konten mit Zugriff auf das Notizbuch, die sich schon einmal angemeldet haben. Sehen kann diese Auswahl, wer mindestens das Recht „Bearbeiten“ hat. Bei gleichen Namen steht die Mailadresse dabei. Nexora braucht dafür keine weiteren Rechte in Entra: Für Freigaben an Gruppen nutzt der Server die Gruppen, die er bei der letzten Anfrage der Person im Token bekommen und gespeichert hat. Änderungen an Gruppen zählen deshalb erst, wenn sich die App der Person wieder mit einem neuen Token meldet.

Für jede Zuweisung speichert der Server, wer sie wann gemacht hat und wann sie gesehen wurde. Wird die Zuweisung zurückgenommen, löscht er den Eintrag. Das Zuweisen braucht Server und Apps ab 0.59.0. Mit älteren Versionen läuft der Abgleich weiter, nur ohne Auswahl der Konten und ohne Meldungen.

### Wer geschrieben hat

Für die Nachfrage vor fremd geändertem Code merkt sich der Server je Seite und Konto, wann es zuletzt am Text geschrieben hat. Abrufen können das alle mit Zugriff auf das Notizbuch, jeweils ohne sich selbst. Was jemand geprüft oder ausgeführt hat, kommt nie auf den Server. Die Nachfrage braucht Server und Apps ab 0.60.0. Ist der Server älter, fragen die Apps bei jedem geänderten oder neuen Code.

Für Seiten von vor 0.60.0 gibt es nur Namen. Ein Name wird nur dann einem Konto zugeordnet, wenn genau ein Konto so heißt. Sonst zählt er als andere Person.

### Frühere Fassungen

Der Server bewahrt Fassungen von Seiten in Team-Notizbüchern 90 Tage auf, höchstens alle 10 Minuten eine, mit den Namen der Schreibenden. Alle mit Zugriff auf das Notizbuch sehen sie. Wiederherstellen darf, wer das Recht „Bearbeiten“ hat. Auch gelöschter Text bleibt so lange lesbar und ist in den Sicherungen enthalten.

### Sicherung zurückspielen

**In der Weboberfläche (ab 0.69.0):** Einstellungen, **Sicherung zurückspielen**. Die Liste zeigt alle Stände mit Datum, Art und Größe: normale Sicherungen, die vor einem Datenbank-Update (`vor-migration-…`) und die vor einem Zurückspielen (`vor-zurueckspielen-…`). Nach der Bestätigung sichert der Server den jetzigen Stand als `vor-zurueckspielen-<Zeit>.db`, beendet sich und tauscht beim nächsten Start die Datenbank. Fehlende Bilder und Anhänge holt er aus `/data/backups/files` zurück, vorhandene bleiben. Das braucht einen Neustart durch Docker (`restart: unless-stopped` wie in `compose.yaml`). Ohne ihn bleibt der Server aus, bis jemand den Container startet. Ist die gewählte Sicherung beim Start nicht mehr da, läuft er mit dem alten Stand weiter und meldet es auf derselben Seite. Das Zurückspielen steht im Protokoll. Sicherungen `vor-zurueckspielen-…` werden wie die `vor-migration-…` nicht automatisch gelöscht.

**Von Hand**, wenn die Weboberfläche nicht startet:

Die Sicherungen liegen im Volume unter `/data/backups`: je Stand eine Datenbank, dazu unter `/data/backups/files` alle Bilder und Anhänge der Team-Notizbücher. Diese Dateien ändern sich nie und gelten für alle Stände. Im Volume sind sie, wenn möglich, nur Verweise (Hardlinks) und brauchen dort keinen zusätzlichen Platz. Vor einem Ausfall des Volumes schützt erst die Kopie auf ein anderes System. Kopiere sie regelmäßig auf ein anderes System und bewahre `NEXORA_SECRET_KEY` getrennt davon auf.

1. Container stoppen.
2. Im Volume `nexora-server.db`, `nexora-server.db-wal` und `nexora-server.db-shm` in einen anderen Ordner verschieben.
3. Die gewünschte Sicherung als `nexora-server.db` zurückkopieren. Die Datei muss dem Benutzer mit der ID 1000 gehören.
4. Fehlt der Ordner `/data/files` oder ein Teil davon, den Inhalt von `/data/backups/files` nach `/data/files` kopieren (auch für Benutzer-ID 1000). Vorhandene Dateien bleiben stehen.
5. Container starten und `/health` prüfen.

Die Desktop-Apps merken, dass der Server auf einem älteren Stand ist, und führen beides zusammen. Was nur auf den PCs liegt, wird wieder übertragen. Weichen zwei Texte voneinander ab, kommt einer als eigene Seite daneben. Seit der Sicherung Gelöschtes oder geänderte Rechte bitte danach prüfen.

## 5. In der Desktop-App verbinden

Kommt der Installer vom Team-Server, ist die Adresse meist schon eingetragen. Die Einrichtung zeigt sie beim ersten Start an, bei vorhandenen Installationen erscheint einmal ein Hinweis. Sonst: **Einstellungen → Team-Server**, Adresse eintragen (`https://nexora.firma.local`), **Mit Microsoft anmelden**. Die App öffnet nur Anmeldeseiten von Microsoft. Der Browser öffnet die Microsoft-Anmeldung; danach zeigt Nexora „Angemeldet als …“. Die Anmeldung bleibt gespeichert, verschlüsselt mit Windows (DPAPI, nur für den eigenen Benutzer).

**Server und Apps müssen zusammenpassen:** Ab 0.62.0 brauchen der Server und alle Apps mindestens Version 0.62.0 (davor 0.58.0). Zuerst den Server aktualisieren, dann die Apps. Ältere Apps können ihre Änderungen so lange nicht übertragen, sie bleiben auf dem PC und kommen nach dem Update. Zum Teilen: Rechtsklick auf das Notizbuch, **Teilen …**. Notizbücher aus dem Bereich Privat und solche mit einer Verbindung zu OneNote oder Obsidian lassen sich nicht teilen. Verschiebe sie zuerst in den Bereich Arbeit oder löse die Verbindung.

### Wenn die Anmeldung im Browser scheitert

Die Anmeldeseite nennt die Nummer von Microsoft und einen Hinweis. Am häufigsten steht die Adresse in Entra unter **Web** statt unter **Single-Page-Webanwendung** (`AADSTS9002326`), oder der Schrägstrich am Ende fehlt (`AADSTS50011`). Die Objekt-ID in `NEXORA_ADMIN_IDS` spielt erst nach der Anmeldung eine Rolle. Änderungen in Entra wirken oft erst nach ein paar Minuten, am besten in einem privaten Fenster testen.

## Image

GitHub Actions (`.github/workflows/server-image.yml`) testet den Server, baut das Image, startet es zur Probe und lädt es bei jedem Release als `ghcr.io/yourshika/nexora-server` mit Versionsnummer und `latest` hoch (linux/amd64). Nach dem ersten Hochladen muss das Paket auf GitHub **einmal auf öffentlich** gestellt sein: GitHub-Profil → **Packages** → `nexora-server` → **Package settings** → **Change visibility**. Sonst braucht Arcane Zugangsdaten für `ghcr.io`.

## Entwickeln

Im Wurzelordner des Repos:

```bash
npm install
npm test --workspace=nexora-server
npm run build:web
```

Server lokal starten (Port 8080, mit der gebauten Weboberfläche): in `server/` mit `NEXORA_TENANT_ID=… NEXORA_CLIENT_ID=… DATA_DIR=./data npm start`. Aufbau: `access.js` Konten, Rollen und Einladungen; `notebooks.js` Team-Notizbücher mit Rechten und Abgleich; `texts.js` gemeinsame Texte und frühere Fassungen; `live.js` offene Anfragen; `assign.js` Zuweisungen; `download.js` Installer der Desktop-App; `editors` (in `texts.js`) wer zuletzt geschrieben hat; `files.js` Bilder und Anhänge; `settings.js` Einstellungen mit Standardwerten; `mail.js`, `backup.js`, `crypt.js`, `db.js`; `app.js` die API; `web/` die Oberfläche mit den Farben aus `src/tokens.css`, der Auswahlliste `src/Select.jsx` und den Rechten `src/Shares.jsx` aus der Desktop-App. Das Gegenstück in der App ist `src/teamsync.js`; `src/teamsync.test.js` prüft beide zusammen.
