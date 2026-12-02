# Install Switchboard on your Mac

This is a local Mac application with a browser dashboard. Each person uses
their own provider accounts, subscriptions and project files. A hosted service
or shared account system is not included.

The macOS installer is a development preview. The offline suite covers setup, downloads and packaging with simulated providers. A first installation on a fresh Mac with real provider sign-ins is still to be verified.

## Guided installation

1. On GitHub, choose **Code → Download ZIP** and extract the folder, or clone the repository.
2. Double-click **Install Switchboard.command**. It opens Terminal and asks
   before installing anything. You can also run `./install.sh` in Terminal.
3. If needed, approve a private Node 24 runtime download from nodejs.org. No
   Homebrew, Xcode, administrator password or system Node replacement is needed.
4. Choose the providers you already have. Approve each official tool install
   separately, or leave it for later. Complete sign-in in the vendor's browser
   or terminal flow. Switchboard never asks for provider passwords or model keys.
5. Choose your Mac name, project folder, lead, quality, permissions, parallel
   agents, dashboard port, network sharing and optional start at login.
6. Review and save. The installer can start and open the dashboard.

**Requirements:** macOS 13.5 or newer, Apple Silicon or Intel, and internet for
downloads/sign-in. Optional Ollama requires macOS 14 or newer. Existing Node
22, 24 or 26 is reused; otherwise Node 24 is installed privately after approval.
The Node archive is checked against the official HTTPS SHA-256 manifest. This
is a checksum check, not GPG signature verification.

The preview uses a terminal installer and is unsigned. Keep Gatekeeper enabled. If macOS blocks the downloaded installer, record the message and the step where it occurred. You can also inspect the source and run the dashboard directly with Node as described in the README.

## What gets installed

| Location | Purpose |
| --- | --- |
| `~/.local/share/switchboard/app` | Stable application files |
| `~/.local/bin/switchboard` | Launcher pinned to the chosen Node executable |
| `~/.local/share/switchboard/node` | Private Node runtime, only if needed |
| `~/.switchboard` | Your settings, private access token, history and service keys |
| `~/switchboard-workspaces` | Default project folder; you can choose another |
| `~/Library/LaunchAgents/com.switchboard.hub.plist` | Optional start-at-login service |

After installation, the downloaded folder can be removed. The stable copy stays
in place. Reinstalling preserves the previous app copy at the printed backup
path; review it before removing it. Keep project/state folders outside the app
folder. If `switchboard` is not on your Terminal PATH, use
`~/.local/bin/switchboard` directly; the installer does not edit your shell files.
Provider installers may make their own documented shell changes.

Provider credentials remain in the vendor's own storage. The start-at-login
file stores a controlled command path and state directory, not your tokens or
the entire Terminal environment. Token environment variables set in a Terminal
are not automatically available to a login service. Use the vendor's persistent
sign-in, then review the dashboard's sign-in status.

## Providers and sign-in

| Provider | Official installer | Sign-in |
| --- | --- | --- |
| Claude Code | [Claude setup](https://code.claude.com/docs/en/setup) | `claude auth login --claudeai` |
| ChatGPT / Codex | [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) | `codex login`, then ChatGPT browser sign-in |
| Grok Build | [Grok setup](https://docs.x.ai/build/overview) | `grok login --oauth` |
| Gemini | [Antigravity CLI](https://antigravity.google/download) | Run `agy` and choose Google sign-in |
| Muse Code, optional | [Muse Code](https://dev.meta.ai/docs/muse-code) | Run `muse`, choose browser sign-in; `/login` in an existing session |
| Ollama, optional | [Ollama for Mac](https://docs.ollama.com/macos) | Install/open Ollama and choose a model yourself |

The wizard downloads a selected vendor installer to a private temporary file,
then runs its documented shell after consent. It does not install tools you
leave unselected. Skip/failure leaves that provider pending; rerun setup later.
It does not buy a subscription, supply an API key or pull an Ollama model.

Muse Code has separate subscription onboarding from the Muse app. Review
[Muse's Contributor mode and subscription settings](https://dev.meta.ai/docs/muse-code/subscriptions)
during its own setup. Switchboard does not change them. Local models handle
easy worker steps. Choose a supported subscription provider to lead.

“CLI sign-in/setup detected” means local discovery succeeded. It does not prove
subscription billing, account permissions or that a model request will work.
Existing API-backed CLI credentials can use that provider's billing mode;
choose the intended account in its own login flow. No model prompt is sent by
setup. The dashboard's optional **Test** action sends a real provider request.

## Return to setup and recover

Run `~/.local/bin/switchboard setup`. Saved settings are defaults in the wizard;
unselected provider choices are disabled, and existing projects, connections,
service keys and access links stay in their existing state folder.

Setup refuses to replace files/settings while a hub or login service is
running. Use the dashboard's Settings for routine changes. To return to the
wizard on a fresh standalone installation, finish/cancel all work first, run
`~/.local/bin/switchboard service uninstall hub`, then run setup again. That
command stops/removes automatic startup; it keeps the app, settings and projects.
Choose start at login again in setup to restore it. For a foreground hub, stop
its Terminal process with Control-C first. This preview has no automatic updater.
Back up your state before updating an existing installation.

Two installers cannot replace the app or login service at once. If an
interruption leaves an empty installation-lock folder, the error prints its
location. Confirm no installer is still running before removing that folder.

Cancelling the final save leaves existing settings unchanged. App/provider
installations already approved remain installed. A failed provider login can be
finished later. A failed service start reports the pending step; it does not
claim the dashboard is running. A second-Mac worker uses the existing
`switchboard join` flow instead of this standalone-hub wizard.

Settings use the existing strict validator, protected backup and conflict checks.
A damaged/stale config is not silently overwritten. Service installation
validates before stopping anything and uses the restart-impact guard; active
work is not forcibly interrupted. Preserve any newer state before recovery.

## Make a local preview ZIP

From the development checkout on a Mac:

```bash
node scripts/package-macos.js /path/to/switchboard-macos-preview.zip
```

The packager includes only application files, this guide and the installer;
it excludes `.git`, personal state, credentials, logs, tests and local settings.
It writes a SHA-256 sidecar and refuses to overwrite an existing ZIP. The ZIP is written to your computer.
