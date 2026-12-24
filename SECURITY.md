# Security

## Local-only design
- The local control API binds to `127.0.0.1` (loopback only).
- Requests are rejected unless the client is loopback (`127.0.0.1`/`::1`).
- Auth uses a local bearer token stored at `~/.agentify-desktop/token.txt` (permissions `0600`).
- The chosen port is written to `~/.agentify-desktop/state.json`.

## Signed-in windows
These hold for the default `electron` backend; the address rule also holds for `chrome-cdp`.
- A page may open a popup only for a sign-in site listed in `popup-policy.mjs` or, from a supported or listed site, a blank one whose name says it is for signing in. An open popup can then go to any address. The popup's own popups follow the same rule.
- A page may write to the clipboard, for its Copy buttons. Camera, microphone, location, notifications, fullscreen and every other permission are refused.
- The app opens only `https` addresses of public host names for `agentify_navigate`, for an image request's project (its `projectUrl` or the default from settings), and for a saved run that is opened, rechecked or retried. The app does not look up where a name leads or check what the page redirects to.

## CAPTCHA policy
- Agentify Desktop does **not** automate CAPTCHA solving.
- When a verification challenge appears, automation pauses and requires manual user intervention.

## Session data
- Electron cookies/localStorage are stored in `~/.agentify-desktop/electron-user-data/`.
- Anyone with local access to the machine may be able to access the signed-in session.

