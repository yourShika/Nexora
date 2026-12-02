import { getToken } from './auth.js'

// Fehler des Servers: status, code (für die passende Seite), fields (je Eingabefeld), count und report (Zahlen zum Bestätigen)
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error ?? `Der Server hat unerwartet geantwortet (${status}).`)
    Object.assign(this, { status, code: body?.code, fields: body?.fields ?? {}, count: body?.count, report: body?.report })
  }
}

export async function api(method, path, body, { open = false } = {}) {
  const headers = {}
  if (!open) headers.authorization = `Bearer ${await getToken()}`
  if (method !== 'GET') headers['content-type'] = 'application/json'
  let res
  try {
    res = await fetch(path, { method, headers, body: ['GET', 'DELETE'].includes(method) ? undefined : JSON.stringify(body ?? {}) })
  } catch {
    throw new Error('Der Nexora-Server ist nicht erreichbar. Prüfe die Verbindung und versuche es noch einmal.')
  }
  const data = await res.json().catch(() => null)
  if (!res.ok || !data) throw new ApiError(res.status, data)
  return data
}
