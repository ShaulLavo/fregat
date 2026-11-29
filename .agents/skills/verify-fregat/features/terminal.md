# Terminal

Shell tabs in the bottom panel, one PTY per tab, registered against the workspace checkout.

## Sub-features

Open tab, type, resize, rename, close (kills the shell), process title in the tab.

## How to get to it (user POV)

The bottom panel's Terminal tab. `address` parameter `bottom=terminal` opens it.

## Driving it with agent:browser

`scenario terminal-background` opens the terminal in code mode, switches to chat mode, and checks that both terminals have the same computed ancestor background layers. Screenshots capture both modes. It does not type into either shell.

`scenario terminal-renderer` right-clicks the terminal and reads the disabled "Renderer: …" row, the tier ghostty picked. `scenario terminal-renderer-webgl` deletes `navigator.gpu` before load, the CLI's stand-in for `--disable-features=WebGPU`, and expects "Renderer: WebGL2". Both reload first, so the scenario causes the mount it checks, then poll the throwaway server's log for that page's `terminal.mount` line (client and server each batch for 5 s) and require its `rendererBackend` to match the row. They need the throwaway server, so they refuse `--shared-dev`.

## Gotchas

Registration is a query keyed by root path; the first tab per root pays it. Terminal input is binary WebSocket frames, not JSON.

- `terminal-cancelled-startup`: hold the checkout request, cancel it on page departure, then type into the restored shell. Restore it again while visible and parked behind Problems. Hold startup frames through the deadline, then use Retry connection and confirm the same shell returns with its output. Deliver a history warning and verify that the status appears and the shell still accepts input.
- `terminal-wasm-navigation-startup`: hold the real WASM request during startup, perform native navigation, and verify that the departed document starts no further acquisition. The destination opens a real terminal.

- `terminal-history`: capture-owned shell IDs only; real output, second viewer replay, reconnect, shared Clear, empty replay afterward, and Restart shell replacing process state while both viewers stay connected. Explicitly clears and kills only its own terminals. The same scenario restarts its throwaway API and checks both viewers retain the live shell token and history.

`scenario bottom-panel-persistence` counts `/terminal` socket opens and closes across every ordinary way of hiding a terminal: the Problems tab, Mod+J, another chat-mode tool, closing the chat tool pane, and Workbench → Chat → Workbench. None may close a socket, entering chat mode may not open one, and the workbench terminal must measure the same when it comes back. Terminals are kept by `lib/keep-alive`, so a parked one is still in the DOM under a `hidden` element; select the visible one.

- `terminal-offline-host`: a disposable committed repository, an interrupted orchestration socket and an offline browser. Checks the unavailable notice and that the host DOM node survives disconnection and reconnect. Runtime reconstruction remains owned by the existing terminal mount lifecycle.

- `terminal-idle-shells`: a native conversation fixture and disposable committed checkout. UI settlement of the first owner retains prompt and busy shells; settlement of the last owner closes the prompt shell while `sleep` runs. Actual shell PIDs and replayed output confirm cleanup and retained history after reattachment. The run kills its capture-owned shells and removes its fixture sessions, project and provider.
