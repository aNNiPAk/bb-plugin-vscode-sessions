# VS Code Sessions for BB

Browse saved VS Code Insiders chats, import them into BB, and optionally continue a chat through the Local ACP bridge.

## Install from GitHub

BB treats Git repositories as managed plugin sources. Install the latest compatible `0.2.x` release:

```powershell
bb plugin install git:https://github.com/aNNiPAk/bb-plugin-vscode-sessions.git@^0.2.0
```

Check for updates and apply them with:

```powershell
bb plugin outdated
bb plugin update vscode-sessions
```

The repository publishes immutable `vX.Y.Z` tags. BB keeps the plugin settings when updating a managed source. The plugin runs as full-trust code inside the BB server.

## What it reads

The catalog and import path read the configured VS Code Insiders profile directly on the BB host. Chat data is not uploaded to GitHub. Missing file diffs are called out in the imported history while the available chat transcript is retained.

For continuation inside VS Code, configure the Local ACP bridge settings (`node`, `client`, `relay`, `pipe`, and `workspace`) to point to a compatible local harness. Import and history browsing do not use that bridge.

By default the plugin reads `%APPDATA%\Code - Insiders`. Set the `profile` plugin setting to use another VS Code Insiders user data directory.

## Development

Requires a compatible BB CLI and Node.js. From this repository root:

```powershell
npm ci
bb plugin build .
```

The source is in `server.ts`, `app.tsx`, `contract.ts`, and `lib/`.
