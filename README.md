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

Version 0.2.8 uses BB's server-side provider SDK (0.6.240 or later) and the standard BB thread importer. It runs on unmodified BB Nightly. Each imported chat belongs to the **VS Code Local Sessions** provider and appears in a section for its VS Code folder. Use **Синхронизировать** to append saved turns, or enable automatic synchronization to check imported chats in the background. Deleting an imported chat in BB leaves the VS Code session intact, and automatic synchronization skips it.

For continuation inside VS Code, run BB and VS Code under the same Windows account and configure the Local ACP bridge settings (`node`, `client`, `relay`, `pipe`, and `workspace`). Open the matching folder in VS Code. Prompts sent from the imported BB chat use the model selected in VS Code and currently support plain text. Import and history browsing read the profile directly.

By default the plugin reads `%APPDATA%\Code - Insiders`. Set the `profile` plugin setting to use another VS Code Insiders user data directory.

Open **Поиск по содержимому** in the catalog to find a phrase in saved prompts, replies, or file references. Results show a matching excerpt and open the chat preview. Chats without a saved project folder are included. Search reads the profile on demand and shows up to 50 of the newest matches.

To import chats without a saved folder, open **Назначить проект чатам без папки**, select the chats, and choose a BB project, one of its ready workspaces and an existing section. The choice is saved in BB.

Chats imported before 0.2.8 keep their original provider. Import the original session through the updated plugin to create a chat owned by the new provider.

Starting with 0.2.9, imported and synchronized VS Code prompts appear as user messages. Existing history is preserved, including prompts already stored with a System Message label.

The imported answer groups the text following the last tool call that precedes the answer. Starting with 0.2.11, saved reasoning, progress updates and available tool output are included in the expandable turn details alongside earlier notes, tools and file changes. This applies when a turn is first recorded in BB.

Open a chat preview and use **Скопировать ссылку** to copy a link for VS Code Insiders or Code - OSS. An imported chat also has a BB link for the current BB server. Opening the original requires Local ACP in the corresponding editor and the profile and workspace that hold the chat.

## Development

Requires a compatible BB CLI and Node.js. From this repository root:

```powershell
npm install
bb plugin build .
```

The source is in `server.ts`, `app.tsx`, `contract.ts`, and `lib/`.
