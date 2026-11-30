// Warum die Microsoft-Anmeldung nicht geklappt hat, mit der Nummer von Microsoft. Nur Nummer oder Kurzname werden gezeigt,
// der ganze Fehlertext kann Angaben zum Konto enthalten
const HINTS = {
  AADSTS9002326: 'In Entra steht die Adresse unter „Web“. Sie muss unter „Single-Page-Webanwendung“ stehen.',
  AADSTS50011: 'Die Adresse in Entra stimmt nicht genau mit dieser überein. Oft fehlt der Schrägstrich am Ende.',
  AADSTS500011: 'In Entra fehlt unter „Eine API verfügbar machen“ die Anwendungs-ID-URI, oder die Client-ID in der .env ist falsch.',
  AADSTS65001: 'In Entra fehlt die Zustimmung zur Berechtigung access_as_user.',
  AADSTS65005: 'In Entra fehlt der Bereich access_as_user oder die Berechtigung dafür.',
  AADSTS50105: 'Dein Konto ist der Anwendung in Entra nicht zugewiesen.',
  AADSTS50020: 'Dieses Konto gehört nicht zu eurem Verzeichnis. Gäste müssen in Entra eingeladen sein.',
  AADSTS700016: 'Die Client-ID oder die Verzeichnis-ID in der .env ist falsch.',
  AADSTS90002: 'Die Verzeichnis-ID in der .env ist falsch.',
  access_denied: 'Die Anmeldung wurde abgebrochen oder die Zustimmung abgelehnt.',
  crypto_nonexistent: 'Der Server muss über https:// geöffnet werden.',
  post_request_failed: 'Der Browser erreicht login.microsoftonline.com nicht. Prüfe Firewall und Proxy.',
  network_error: 'Der Browser erreicht login.microsoftonline.com nicht. Prüfe Firewall und Proxy.',
  state_not_found: 'Die Anmeldung gehört zu einem anderen Tab. Öffne die Seite neu.',
  no_token_request_cache_error: 'Die Anmeldung gehört zu einem anderen Tab. Öffne die Seite neu.',
}

export function signInError(e) {
  const text = [e?.errorMessage, e?.message].filter(Boolean).join(' ')
  const number = /\bAADSTS\d{4,8}\b/.exec(text)?.[0]
  const name = /^[a-z_]{3,60}$/.test(e?.errorCode ?? '') ? e.errorCode : null
  const code = number ?? name
  const hint = HINTS[number] ?? HINTS[name]
  return `Die Anmeldung bei Microsoft hat nicht geklappt.${hint ? ` ${hint}` : ' Versuche es noch einmal.'}${code ? ` (${code})` : ''}`
}
