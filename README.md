# YouTube to Claude Summary

A Chrome/Brave extension that summarizes the YouTube video you are watching in 5 or 10 bullet points, each with a fact-check verdict, or with a prompt you write. It reads the video's captions, then hands them to Claude where you choose in the popup's **Opens in** dropdown:

| Choice | Needs | Summary opens in |
|---|---|---|
| **Herdr** | Claude Code and a running Herdr server | a new tab named `YT: <video title>`, running Claude Code, in one Herdr workspace named `YouTube summaries` that every summary shares (made on first use) |
| **Code** | Claude Code | a new terminal window running Claude Code |
| **App** | the Claude desktop app | a new chat in the app with the message filled in: press Enter. A transcript too long for the app's link (over about 14,000 characters, roughly 15 minutes of talk) goes on the clipboard instead: press Cmd+V (macOS) or Ctrl+V after the filled-in instructions, then Enter |
| **IDE** | VS Code, Cursor, Windsurf, VS Code Insiders or VSCodium, with Anthropic's Claude Code extension | a new Claude Code tab in the focused editor window with the prompt filled in: press Enter |
| **Web** | nothing | a new claude.ai conversation in the browser |

The dropdown lists Web (claude.ai), App (Claude desktop), Code (terminal), Herdr and IDE (VS Code, Cursor…). Web is the default until you pick another one. Choices this machine cannot use are disabled and marked "unavailable"; hover over one for the reason. If your stored choice stops working (for example Herdr is not running), the popup shows Web and says why. The choice is stored per browser profile on each machine, and the keyboard shortcut uses it. If the chosen route fails, the summary falls back to claude.ai.

Works on Windows, macOS and Linux, in any Chromium browser (Chrome, Brave, Edge, Chromium, Vivaldi).

## Install

Setting it up for someone else, or having Claude do it? Hand the agent [SETUP.md](SETUP.md): it covers every supported browser on macOS, Windows and Linux, and says which steps need a person.

1. Install the helper (needs Python 3.9+; run it from a terminal where `claude` and `herdr` work):
   - macOS / Linux: `python3 install.py`
   - Windows: `py install.py`
2. Open `brave://extensions` (or `chrome://extensions`), turn on **Developer mode**, click **Load unpacked**, and pick the `extension` folder.
   On macOS, `tools/load_into_browsers_macos.command` does this for every installed Chrome and Brave: double-click it (Terminal needs Accessibility permission, and the screen must be unlocked). It logs to `~/.yt-claude-summary/load_browsers.log`.
   On Linux with Chromium, you can instead add the folder to the `--load-extension=` line of `~/.config/chromium-flags.conf` (Arch and Omarchy read that file at every start), then restart Chromium.
3. Open a YouTube video, click the extension icon, pick **5**, **10** or **Custom**, pick where it opens, click **Summarize**. Or press **Alt+Shift+Y** (change it at `brave://extensions/shortcuts`); the shortcut uses the last choices made in the popup.

**Custom** shows a text box with the default instructions to edit. Your text replaces the summary instructions on every route; the video details and transcript still follow it. It is saved as you type (up to 2,500 characters, synced with your browser profile). **Reset to default** brings the standard text back.

The first time Claude Code opens, it asks whether you trust the folder `~/.yt-claude-summary`. Say yes once; that folder only holds the transcripts this tool writes.

Skip step 1 on a machine without Claude Code: the extension then always uses claude.ai.

## How it works

- **Transcript.** The extension asks YouTube's player API for the caption tracks as the iOS app, then as the Android VR app. Those caption links work without the token YouTube's web player now needs. If both fail, it opens the video's own **Show transcript** panel and reads it. It prefers manual captions in your browser language, then auto-generated ones, then any language. Claude writes the summary in English either way.
- **Point of view.** The default instructions tell Claude the video makes a point, not only a list of facts: bullet 1 gives the creator's point and why they made the video, each later bullet says what it does for that point (a reason, evidence, a turn), and the last bullet gives what the creator wants the viewer to take away or do. Bullets run up to 20 words so they can carry that link. A custom prompt saved before 1.4.0 keeps its old wording until you click **Reset to default**.
- **Fact check.** The default instructions have Claude write the bullets from the transcript alone, so they report what the video says, then check each bullet against sources outside the video. Each bullet ends with one verdict: `[Accurate: source]`, `[Inaccurate: what is true, source]`, `[Disputed: the disagreement, source]`, `[Unverified]` or `[No claim]` (an opinion, a prediction, a personal story or an instruction). The last line reads "Checked with web search." or "Checked from memory, no web search.", so you can tell how much weight the verdicts carry. Claude Code searches the web by itself. On claude.ai and in the app, Claude searches when web search is available to your account ([Anthropic's help page](https://support.claude.com/en/articles/10684626-enable-and-use-web-search)). **Custom** starts from the same text; a custom prompt you saved before 1.3.0 keeps its old wording until you click **Reset to default**.
- **Detection.** A browser extension cannot see local programs, so `install.py` registers a small native messaging helper (`native_host/`, Python standard library only). The extension asks it on each request whether `claude` exists and whether `herdr status` reports a running server. The helper also searches the usual install folders, because a browser-launched process may have a shorter `PATH` than your terminal.
- **Claude Code route.** The helper saves the transcript to `~/.yt-claude-summary/transcripts/<date>_<time>_<videoId>.md`, with the instructions and video details at the top, then starts Claude Code in `~/.yt-claude-summary` with a one-line prompt pointing at that file.
  - Herdr: finds the workspace labelled `YouTube summaries` (`herdr workspace list`) and runs `herdr tab create --workspace <id> --label "YT: <title>" --focus`; if there is none, `herdr workspace create --label "YouTube summaries" --focus` and its first tab is renamed. Then `herdr agent start --kind claude -- "<prompt>"` in the new tab's pane.
  - Terminal: Terminal.app on macOS; Windows Terminal, or Command Prompt if that is missing, on Windows; on Linux `$TERMINAL`, then the first of x-terminal-emulator, gnome-terminal, konsole, xfce4-terminal, kitty, alacritty, wezterm, foot, tilix, terminator or xterm.
  - If the launch fails, the extension falls back to claude.ai.
- **Claude app route.** The helper opens `claude://claude.ai/new?q=<message>&surface=chat`, the link the app's own macOS "Ask Claude" service uses, with the OS's own URL opener: `open` on macOS, `os.startfile` on Windows, `xdg-open` (or `gio open`) on Linux. The app keeps at most 14,336 characters of `q`, so a longer message sends only the instructions in the link and copies the video details and transcript to the clipboard with the browser's own API (straight from the service worker on Chrome 157 and later, through an offscreen document on older versions). It finds the app by its `claude://` registration: the `claude` key under `HKEY_CLASSES_ROOT` on Windows, `xdg-mime query default x-scheme-handler/claude` on Linux, `Claude.app` (or Spotlight by bundle ID) on macOS. A long paste becomes an attachment in the chat.
- **IDE route.** The helper looks for a folder named `anthropic.claude-code-*` in each editor's extensions folder under your home directory: `~/.vscode/extensions` (VS Code), `~/.cursor/extensions` (Cursor), `~/.windsurf/extensions` (Windsurf), `~/.vscode-insiders/extensions` (VS Code Insiders), `~/.vscode-oss/extensions` (VSCodium), in that order, and uses the first editor that has it. It writes the transcript file like the Claude Code route, then opens `<scheme>://anthropic.claude-code/open?prompt=<one-line prompt>` (`vscode`, `cursor`, `windsurf`, `vscode-insiders` or `vscodium`) with the OS's own URL opener, as the App route does. The prompt points at the transcript by its full path and is filled in, not sent: press Enter in the editor's Claude Code tab. The editor starts first if it is not running. The first time, it asks "Allow 'Claude Code for VS Code' extension to open this URI?": click **Open** (tick **Do not ask me again** to skip it later). Claude Code may also ask permission to read the transcript file because it sits outside the folder you have open. JetBrains editors are not supported: their Claude Code plugin has no link that opens it. Needs helper 1.2.0 or later.
- **claude.ai route.** The extension opens `claude.ai/new`, types the instructions into the message box, pastes the transcript (claude.ai turns a long paste into an attachment), and sends it. If claude.ai first asks you to log in or pass a security check, do that in the same tab within 10 minutes and the summary sends by itself.

## Housekeeping

- **Focus.** The new Herdr tab (and its workspace), terminal window, Claude app or claude.ai tab comes to the front.
- **14-day retention.** Transcripts older than 14 days are deleted, and Herdr tabs this tool opened are closed after 14 days. Only tabs it recorded, still carrying their label and not on screen, are closed; closing the last tab closes the `YouTube summaries` workspace too. claude.ai handoff jobs expire after 10 minutes.

## Files

| Path | What it is |
|---|---|
| `extension/` | The browser extension (Manifest V3). Load this folder. |
| `extension/prompt.js` | The summary instructions and custom-prompt handling, shared by every route. |
| `extension/offscreen.html`, `offscreen.js` | Copies the Claude app prompt to the clipboard for the service worker. |
| `native_host/` | The helper the browser starts: `yt_claude_host.py` (entry), `host_lib.py` (functions). |
| `install.py`, `install_lib.py` | Installs and registers the helper; `--uninstall` removes it. |
| `tools/load_into_browsers_macos.command` | macOS: loads the extension into each installed Chrome and Brave by driving their extensions page. |
| `tools/finish_browser_setup_macos.sh` | macOS: `--install` adds a launchd job that runs the loader once the screen is unlocked and Terminal has Accessibility, then removes itself. |
| `tools/make_icons.py` | Redraws the icons (needs Pillow). |
| `tests/` | `pytest tests` for the helper and installer; `node --test tests/extension.test.mjs` for the extension. |

`install.py` copies the helper into `~/.yt-claude-summary/host/` and registers it for every Chromium browser it finds: manifest files under each browser's `NativeMessagingHosts` folder on macOS and Linux, `HKEY_CURRENT_USER` registry keys on Windows. The extension ID is fixed by the `key` in `extension/manifest.json` (`iieedpeopdmggmgeobnfgdifnednfhaa`), so the registration works on every machine without editing anything.

## Troubleshooting

- **Popup says it opens in claude.ai although Claude Code is installed.** Hover over a disabled dropdown choice for the helper's error. Re-run `install.py`, then restart the browser.
- **Popup says "Helper is out of date".** The extension updated but the helper copy in `~/.yt-claude-summary/host` did not: run `install.py` again. Until then the dropdown shows Web; App and IDE are disabled.
- **Check the helper by hand:** `~/.yt-claude-summary/host/yt_claude_host.sh --self-test` (Windows: `%USERPROFILE%\.yt-claude-summary\host\yt_claude_host.bat --self-test`) prints what it detects. Errors go to `~/.yt-claude-summary/host.log`.
- **Changed the extension's files (or pulled an update)?** Nothing to do: within 5 minutes the extension reloads itself, once no summary is starting. On Linux, when it is loaded through `chromium-flags.conf`, restart Chromium instead.
- **"No transcript found"** means the video has no captions and no transcript panel. Nothing to summarize from.
- **A different terminal on Linux:** set `TERMINAL` in the environment the browser starts with.

## Uninstall

`python3 install.py --uninstall` (Windows: `py install.py --uninstall`), then remove the extension from the extensions page. Transcripts stay in `~/.yt-claude-summary/transcripts/` until you delete that folder.

## Development

- Tests: `python -m pytest tests -q` and `node --test tests/extension.test.mjs`.
- To force the claude.ai route on a machine that has Claude Code, run this in the extension's service worker console: `chrome.storage.local.set({forceRoute: 'browser'})`. Undo it with `chrome.storage.local.remove('forceRoute')`.
