// Microsoft-Anmeldung im Browser (Code-Ablauf mit PKCE, ganze Seite, keine Popups oder iframes).
// Das Token liegt nur in diesem Browser-Tab (sessionStorage); der Server setzt keine Cookies
import { CacheLookupPolicy, PublicClientApplication } from '@azure/msal-browser'

let msal = null
let scopes = []
// Nur "vite dev": Test-Token statt Entra. Im Produktions-Bau fällt dieser Teil ganz weg
const testToken = () => (import.meta.env.DEV ? sessionStorage.getItem('nexora-test-token') : null)

export class SignedOut extends Error {}

// Gibt die angemeldete Person zurück oder null
export async function startAuth(config) {
  if (testToken()) return { username: 'test' }
  scopes = [config.scope]
  msal = new PublicClientApplication({
    auth: { clientId: config.clientId, authority: config.authority, redirectUri: `${location.origin}/`, postLogoutRedirectUri: `${location.origin}/` },
    cache: { cacheLocation: 'sessionStorage' },
  })
  await msal.initialize()
  const result = await msal.handleRedirectPromise()
  if (result?.account) msal.setActiveAccount(result.account)
  else if (!msal.getActiveAccount()) msal.setActiveAccount(msal.getAllAccounts()[0] ?? null)
  return msal.getActiveAccount()
}

export const login = (other = false) => msal.loginRedirect({ scopes, ...(other && { prompt: 'select_account' }) })

// Nur hier abmelden, nicht bei Microsoft in anderen Tabs
export async function logout() {
  if (import.meta.env.DEV) sessionStorage.removeItem('nexora-test-token')
  await msal?.clearCache({ account: msal.getActiveAccount() })
  location.assign('/')
}

export async function getToken() {
  if (testToken()) return testToken()
  const account = msal?.getActiveAccount()
  if (!account) throw new SignedOut('Du bist nicht angemeldet.')
  try {
    // Ohne iframe-Erneuerung: die Schutz-Kopfzeilen verbieten jede Einbettung
    return (await msal.acquireTokenSilent({ scopes, account, cacheLookupPolicy: CacheLookupPolicy.AccessTokenAndRefreshToken })).accessToken
  } catch (e) {
    console.error(e)
    if (!navigator.onLine) throw new Error('Keine Netzwerkverbindung. Prüfe die Verbindung und versuche es noch einmal.')
    throw new SignedOut('Deine Anmeldung ist abgelaufen. Melde dich neu an.')
  }
}
