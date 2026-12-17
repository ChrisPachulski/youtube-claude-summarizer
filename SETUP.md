# Setup guide for Claude (or any agent)

This guide is for an AI agent such as Claude Code that is installing this extension for a person, on macOS, Windows or Linux, in the browser they choose. A person can follow it too. Every step says who does it: **you** (the agent, from a terminal) or **the person** (a click in the browser; on macOS with Chrome or Brave a script can do it, see step 5).

## 1. Ask the person two things (you)

1. **Which browser?** Supported: Google Chrome, Brave, Microsoft Edge, Chromium and Vivaldi on all three systems, and Arc on macOS. Another Chromium browser (Opera, Arc on Windows, and so on) can always use the **Web** choice. On macOS and Linux it may also reach the helper if you register its user-data folder (step 4), but that is untested. **Firefox and Safari are not supported.** The extension uses Chromium-only APIs (Manifest V3, native messaging, offscreen documents). If they use one of those, tell them so and stop.
2. **Which model, and where should summaries open?** Claude is the default; Gemini and Codex are the other choices in the popup's **Model** dropdown. This decides what else to install (step 3). Any of these works, and **Web** needs nothing extra. For Claude:

| Choice in the popup | Needs on this machine |
|---|---|
| Web (claude.ai) | nothing; the person must be logged in to claude.ai |
| App (Claude desktop) | the Claude desktop app |
| Code (terminal) | the Claude Code CLI (`claude`) |
| Herdr | the Claude Code CLI and a running Herdr server |
| Rex | the Claude Code CLI and a running Rex server (https://www.superlogical.com/rex; on macOS the Rex app runs it, on Linux and Windows `rex server install`) |
| an editor by name (VS Code, Cursor, Windsurf, …) | that editor with Anthropic's Claude Code extension; the helper finds any VS Code-based editor from its `product.json` |
| T3 Code | the T3 Code app and the Claude Code CLI (the prompt goes on the clipboard) |

For Gemini: **Web (gemini.google.com)** needs nothing; **CLI (terminal)**, **Herdr** and **Rex** need the Antigravity CLI (`agy`) or the Gemini CLI (`gemini`); **App (Antigravity)** needs the Antigravity desktop app (https://antigravity.google/download, or `brew install --cask antigravity` on macOS), and signed in (on macOS the helper sends the prompt itself, and opens the app on the conversation when the browser or Terminal has Accessibility; elsewhere you press Enter); there is no editor choice. For Codex: **Web (chatgpt.com)** needs nothing; **App (Codex desktop)** needs the Codex desktop app (on macOS it is the ChatGPT app with Codex) and a Codex CLI, either installed or the one inside the app; **CLI (terminal)**, **Herdr** and **Rex** need the Codex CLI (`codex`); an editor needs OpenAI's Codex extension (its Codex panel opens and the prompt goes on the clipboard), and T3 Code needs the Codex CLI.

## 2. Check the basics (you)

- **git**: `git --version`.
- **Python 3.9 or later**: `python3 --version` on macOS and Linux, `py --version` on Windows. The helper and installer are written to run on macOS's system Python 3.9. Only the standard library is used, so no pip installs are needed.
  <!-- evergreen: unverified - Python 3.9 was not run by the audit; native_host/host_lib.py:25 docstring still says 3.10+ while commit a1bd09a made the code 3.9-compatible -->
- **The browser**: confirm it is installed. Look for its folder (step 6 lists them) or its app.

## 3. Install what the person's choice needs (you)

- **Code or Herdr**: install the Claude Code CLI using Anthropic's current instructions at https://code.claude.com/docs/en/setup. Then check that `claude --version` works in a new terminal. Herdr is a separate tool; only set it up if the person already uses it.
- **An editor**: with VS Code installed, run `code --install-extension anthropic.claude-code`. On macOS, if `code` is not on the PATH, use `"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"`. For Cursor, Windsurf or VSCodium, install Anthropic's Claude Code extension from that editor's extensions view. The person must sign in to Claude in the editor once.
- **App**: the person installs the Claude desktop app from https://claude.ai/download and signs in.
- **Gemini CLI choices**: install the Antigravity CLI with Google's instructions at https://antigravity.google/docs/cli/install, then check `agy --version` in a new terminal; the person signs in once with `agy login`. The Gemini CLI (`gemini`) works too when `agy` is absent.
- **Codex CLI choices**: install the Codex CLI with OpenAI's instructions at https://developers.openai.com/codex/cli, then check `codex --version`; the person signs in once with `codex login`.
- **Codex App**: the person installs the Codex desktop app from https://developers.openai.com/codex/app and signs in.

## 4. Clone the repo and register the helper (you)

Pick a permanent folder. The browser loads the extension from this folder, so it must not be moved or deleted later.

```sh
git clone https://github.com/ChrisPachulski/youtube-summary.git
cd youtube-summary
python3 install.py        # macOS / Linux
py install.py             # Windows
```

Run it from a terminal where the CLIs the person uses (`claude`, `agy` or `gemini`, `codex`, `herdr`) already work: `install.py` records where they are. It copies the helper into `~/.yt-summary/host` (`%USERPROFILE%\.yt-summary\host` on Windows), first moving a `~/.yt-claude-summary` folder left by an older install to that name, and registers it with every supported browser it finds:

- **macOS**: a manifest file in each browser's `NativeMessagingHosts` folder under `~/Library/Application Support` (Chrome, Chrome Beta, Chrome Canary, Chromium, Brave, Brave Beta, Edge, Vivaldi, Arc).
- **Linux**: the same, under `~/.config` (or `$XDG_CONFIG_HOME`) (Chrome, Chrome Beta, Chrome unstable, Chromium, Brave, Brave Beta, Edge, Vivaldi).
- **Windows**: `HKEY_CURRENT_USER` registry keys for Chrome, Chromium, Brave, Edge and Vivaldi.

**Other Chromium browsers (macOS and Linux only):** add `--browser-dir "<the browser's user-data folder>"` (repeatable; remembered, so later runs and `--uninstall` include it). `install.py` puts the helper's manifest in a `NativeMessagingHosts` folder inside it. Whether a given browser reads it from there is untested. On Windows the option is accepted but ignored, so only the five browsers above get the helper. Any other browser still works with the **Web** choice.

**Read the output.** It lists every place it registered. If it says `WARNING: no Chromium browser folders found`, the browser has never been opened, or it keeps its data somewhere else. Open the browser once, then run `install.py` again (or pass `--browser-dir`).

Browsers installed as a Flatpak or Snap on Linux keep their data in a sandbox (under `~/.var/app/` or `~/snap/`), and that sandbox can stop the browser from starting the helper. This combination is untested. If the popup later says the helper is not reachable, use **Web**, or a non-sandboxed install of the browser.

## 5. Load the extension into the browser (usually the person)

An extension from outside the browser's store normally goes in through the browser's own extensions page (the launch-flag route below is the exception). Ask the person to:

1. Open the extensions page: type `chrome://extensions` in the address bar. Brave, Edge, Vivaldi and Arc accept that address too and open their own extensions page.
2. Turn on **Developer mode** (a toggle at the top right; on Edge it is in the left sidebar).
3. Click **Load unpacked** and choose the repo's `extension` folder (the one with `manifest.json` in it, not the repo root).
4. Restart the browser once, so it picks up the helper registered in step 4.

Ways you can do this step instead of the person:

- **macOS, Chrome or Brave**: `tools/load_into_browsers_macos.command` drives the extensions page for every installed Chrome and Brave. It needs Terminal to have Accessibility permission (System Settings → Privacy & Security → Accessibility). Only the person can switch that on, and the screen must be unlocked. Open it with `open -a Terminal tools/load_into_browsers_macos.command`, and read `~/.yt-summary/load_browsers.log` for the result. `tools/finish_browser_setup_macos.sh --install` adds a background job that checks every 2 minutes, runs the loader at most every 10 minutes (once a day while Terminal lacks Accessibility, never while the screen is locked), and removes itself when Chrome and Brave in /Applications have the extension in their last-used profile, or after 14 days.
- **Linux, Chromium**: add the `extension` folder's full path to the `--load-extension=` flag in `~/.config/chromium-flags.conf` (Arch-based distributions read that file at every start), then restart Chromium.
- **Windows**: no automated path; the person clicks **Load unpacked**.

The extension's ID is always `iieedpeopdmggmgeobnfgdifnednfhaa` (pinned by the `key` in `extension/manifest.json`). That ID is what the helper registration allows, so do not repack the extension with a different key.

## 6. Verify (you)

1. **Helper**: `~/.yt-summary/host/yt_claude_host.sh --self-test` (Windows: `%USERPROFILE%\.yt-summary\host\yt_claude_host.bat --self-test`). It prints JSON. Check `host_version`, `claude_path` (for Code or Herdr), `herdr_running` (for Herdr), `claude_app` (for App) and `ide_editors` (for IDE: it should list the editor).
2. **Extension is in the browser and on**: read the browser profile's `Secure Preferences` file (JSON). The extension should appear under `extensions.settings.iieedpeopdmggmgeobnfgdifnednfhaa` with no `disable_reasons`. Each browser keeps its profiles here (the profile is usually `Default`; `Local State` → `profile.last_used` names the current one):

| Browser | macOS (`~/Library/Application Support/…`) | Linux (`~/.config/…`) | Windows (`%LOCALAPPDATA%\…`) |
|---|---|---|---|
| Chrome | `Google/Chrome` | `google-chrome` | `Google\Chrome\User Data` |
| Brave | `BraveSoftware/Brave-Browser` | `BraveSoftware/Brave-Browser` | `BraveSoftware\Brave-Browser\User Data` |
| Edge | `Microsoft Edge` | `microsoft-edge` | `Microsoft\Edge\User Data` |
| Chromium | `Chromium` | `chromium` | `Chromium\User Data` |
| Vivaldi | `Vivaldi` | `vivaldi` | `Vivaldi\User Data` |
| Arc | `Arc/User Data` | not available | not registered by `install.py` |

3. **End to end (the person)**: open a YouTube video that has captions, click the extension icon (pin it from the browser's extensions menu first if it is hidden), pick a length and an **Opens in** choice, and click **Summarize**. Choices this machine can't use are marked "— unavailable"; hover over one for the reason. Web is the default until they pick another.

## 7. Updating later (you)

- `git pull` in the repo. On macOS and Windows the extension notices the changed code within about 5 minutes and reloads itself once no summary is pending. On Linux with `--load-extension`, restart Chromium.
- If the popup says **Helper is out of date**, run `install.py` again: a pull does not update the copy in `~/.yt-summary/host`.

## 8. Removing it (you, then the person)

`python3 install.py --uninstall` (Windows: `py install.py --uninstall`). It also clears the `--browser-dir` folders that earlier installs recorded; a folder given to an older `install.py`, from before it kept that record, has to be passed again. Then the person removes the extension on the extensions page. Transcripts stay in `~/.yt-summary/transcripts` until that folder is deleted; while the helper is installed and in use, it deletes any older than 14 days.
