# VS Code Sessions for BB

Browse saved VS Code Insiders chats, import them into BB, and optionally continue a chat through the Local ACP bridge.

## Install from GitHub

BB treats Git repositories as managed plugin sources. Install the latest compatible release in the 0.2 series:

```powershell
bb plugin install 'git:https://github.com/aNNiPAk/bb-plugin-vscode-sessions.git@0.2.x'
```

Check for updates and apply them with:

```powershell
bb plugin outdated
bb plugin update vscode-sessions
```

BB resolves updates from version tags such as `v0.2.1` and keeps plugin settings when updating a managed source. The plugin runs as full-trust code inside the BB server.

On Windows, if BB reports `Filename too long` during Git installation or update, run `git config --global core.longpaths true` under the Windows account that runs the BB server, then retry.

## What it reads

The catalog and import path read the configured VS Code Insiders profile directly on the BB host. Chat data is not uploaded to GitHub. Missing file diffs are called out in the imported history while the available chat transcript is retained.

For continuation inside VS Code, configure the Local ACP bridge settings (`node`, `client`, `relay`, `pipe`, and `workspace`) to point to a compatible local harness. Import and history browsing do not use that bridge.

By default the plugin reads `%APPDATA%\Code - Insiders`. Set the `profile` plugin setting to use another VS Code Insiders user data directory.

Open **Поиск по содержимому** in the catalog to find a phrase in saved prompts, replies, or file references. Results show a matching excerpt and open the chat preview. Chats without a saved project folder are included. Search reads the profile on demand and shows up to 50 of the newest matches.

To import chats without a saved folder, open **Назначить проект чатам без папки**, select the chats, and choose a BB project, one of its ready workspaces and an existing section. This uses the existing VS Code import patch for BB. If BB imports a chat but fails to place it in the section, retry with the same workspace to place the existing chat. The chosen workspace is stored in BB for subsequent imports and does not change the VS Code profile.

Open a chat preview and use **Скопировать ссылку** to copy a link for VS Code Insiders or Code - OSS. An imported chat also has a BB link for the current BB server. Opening the original requires Local ACP in the corresponding editor and the profile and workspace that hold the chat.

## Development

Requires a compatible BB CLI and Node.js. From this repository root:

```powershell
npm ci
bb plugin build .
```

The source is in `server.ts`, `app.tsx`, `contract.ts`, and `lib/`.
