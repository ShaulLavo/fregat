# Terminal host

Each state root has one authenticated Unix-socket host that owns its PTYs. A server restart
closes its connection. The next server adopts the leases and replays output from the committed
byte offset for each shell's epoch. A host restart changes the epoch, and a new shell starts
at byte zero. Earlier scrollback stays visible.

Live output reaches viewers while SQLite writes are pending. The server buffers up to 64 KiB
per shell and flushes after 250 ms, when the buffer fills, or on exit. One SQLite transaction
saves scrollback and advances the cursor. Failed writes leave the cursor at the last committed
byte. The server replays missing bytes from the host's 1 MiB ring. If the ring no longer holds
an interval, the server records a gap in scrollback. When it cannot establish the end of the
old stream, it records an interruption.

The host retains up to 32 exited rings. It drops a ring when the server acknowledges a cursor
that covers the final byte of that epoch. An exit notification or another attach leaves the
ring available. Clearing scrollback commits an intentional discard through the last received
byte. Closing or restarting a terminal ends its shell.

The platform database runs with SQLite WAL and `PRAGMA synchronous = NORMAL`. An ordinary
server failure leaves the cursor and scrollback at the same committed boundary. Machine or
storage power loss can roll both back by recent transactions. Legacy scrollback keeps its
bytes and gets an interruption marker at the old boundary. When upgrading a saved state root
to terminal host protocol 2, stop the old host before restarting the paired server and host.

Linux uses a transient `platform-pty-<id>.scope` when the systemd user manager is reachable.
Other systems use a detached process. The host reports its actual cgroup, build, and protocol
in `GET /release` as `terminalHost`. The source build has null release metadata.

The host exits after 30 seconds without a live shell or client. A standalone desktop owns a
separate state root and leases the host PID. Desktop quit sends `shutdown` after stopping its
server, waits for shell cleanup, and releases the lease. Shared-dev desktop windows leave the
shared server's host to its owner. Relaunch cleanup verifies the saved process identity.

Socket adoption checks the authenticated PID against the manifest and process start identity.
An exclusive SQLite transaction elects one host before it publishes its manifest and socket.
The manifest lives beside the socket. Isolated browser runs stop their host before deleting
their temporary home. Host launch, adoption, attach replay and orphan cleanup each log one
structured event; command lines and terminal output stay out of those events.

A worktree's shells outlive the sessions that use it, with one exception (LIFE-04): once the last live session on a worktree settles or archives, its shells whose foreground is the shell itself close, and their saved output stays. A shell running
a program stays open.

Restart check: two real server processes on a spare loopback port and a temporary state root. The host and shell PIDs survive the restart, terminal output advances (byte 124 to 198), and systemd reports the host's own active scope. A reconnect regression test fails if recovery is not awaited. Production restart verification and
the 24-hour log census are not done yet.
