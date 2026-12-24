# Security

## Local-only design
- The local control API binds to `127.0.0.1` (loopback only).
- Requests are rejected unless the client is loopback (`127.0.0.1`/`::1`).
- Auth uses a local bearer token stored at `~/.agentify-desktop/token.txt` (permissions `0600`).
- The chosen port is written to `~/.agentify-desktop/state.json`.

## Signed-in windows
These hold for the default `electron` backend; the address rule also holds for `chrome-cdp`.
- A page may open a popup only for a listed sign-in site, or a blank one whose name says it is for signing in. The popup's own popups follow the same rule.
- A page may write to the clipboard, for its Copy buttons. Camera, microphone, location, notifications and every other permission are refused.
- `agentify_navigate`, and a `projectUrl` passed with an image request, open `https` addresses of public host names only. The app does not look up where a name leads or follow what the page redirects to.

## CAPTCHA policy
- Agentify Desktop does **not** automate CAPTCHA solving.
- When a verification challenge appears, automation pauses and requires manual user intervention.

## Session data
- Electron cookies/localStorage are stored in `~/.agentify-desktop/electron-user-data/`.
- Anyone with local access to the machine may be able to access the signed-in session.

