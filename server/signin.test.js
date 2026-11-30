import { test } from 'node:test'
import assert from 'node:assert/strict'
import { signInError } from './web/signin.js'

test('Anmeldefehler: Nummer und Hinweis, aber nie der ganze Fehlertext', () => {
  const e = { errorCode: 'invalid_request', errorMessage: "AADSTS9002326: Cross-origin token redemption is permitted only for the 'Single-Page Application'. Trace ID: geheim-123" }
  const text = signInError(e)
  assert.match(text, /Single-Page-Webanwendung/)
  assert.match(text, /\(AADSTS9002326\)$/)
  assert.ok(!text.includes('geheim-123'))
  assert.match(signInError({ errorCode: 'access_denied', message: 'AADSTS65004: User declined' }), /abgebrochen.*\(AADSTS65004\)$/)
  assert.match(signInError({ errorCode: 'crypto_nonexistent' }), /https:\/\/.*\(crypto_nonexistent\)$/)
  assert.equal(signInError(new Error('irgendwas')), 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuche es noch einmal.')
  assert.equal(signInError({ errorCode: '<b>x</b>' }), 'Die Anmeldung bei Microsoft hat nicht geklappt. Versuche es noch einmal.')
})
