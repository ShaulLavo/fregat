import { expect, test } from 'vitest'
import { classifySshTrace } from '../trace'

test('verbose SSH diagnostics retain lifecycle events and discard key and prompt contents', () => {
  const lines = [
    'debug1: Offering public key: /fixture/key ED25519 SHA256:fixture-fingerprint',
    'debug1: read_passphrase: fixture prompt contents',
    'debug1: identity file /fixture/key type 3',
    'debug1: get_agent_identities: agent returned 2 keys',
    'debug1: mux_client_request_session: master session id: 3',
    'debug1: mux_client_request_alive: done pid=123',
    'debug1: Control socket "/fixture/control.sock" does not exist',
    'debug1: ControlPersist timeout expired',
    'Authenticated to 127.0.0.1 ([127.0.0.1]:1234) using "publickey".',
  ]
  expect(lines.map(classifySshTrace)).toEqual([
    null,
    null,
    null,
    { kind: 'get_agent_identities' },
    { kind: 'mux_client_request_session' },
    { kind: 'mux_client_request_alive', pid: 123 },
    { kind: 'control-socket-missing' },
    { kind: 'master-expired' },
    { kind: 'authenticated' },
  ])
})
