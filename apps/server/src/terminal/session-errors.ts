import { defineErrorCatalog } from 'evlog'

export const terminalSessionErrors = defineErrorCatalog('provider', {
  TERMINAL_UNSUPPORTED: {
    status: 400,
    message: 'Only Claude sessions can open in a terminal',
    why: 'Opening a chat in a terminal needs an enabled Claude provider, and this session uses another one.',
    fix: 'Choose a Claude session or use the chat view.',
  },
  TERMINAL_SESSION_INVALID: {
    status: 409,
    message: 'The session cannot open in this terminal',
    why: 'The session was deleted, belongs to another folder, or is still working.',
    fix: 'Wait for the current turn to finish, then open the session from its own folder.',
  },
})
