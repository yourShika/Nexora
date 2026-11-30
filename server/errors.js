// Fehler, die Browser und Desktop-App zeigen dürfen. extra.code für die Oberfläche, extra.fields je Eingabefeld
export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    this.extra = extra
  }
}
