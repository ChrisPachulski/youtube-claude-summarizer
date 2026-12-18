<h1 align="center"><img src=".github/assets/logo.png" width="96" height="96" alt="YouTube to Claude Summary logo"><br>YouTube to Claude Summary</h1>

<p align="center"><em>A summary that only repeats the video is a shorter way to be wrong. Every bullet here ends in a verdict.</em></p>

<p align="center">
  <a href="extension/manifest.json"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2FChrisPachulski%2Fyoutube-summary%2Fmain%2Fextension%2Fmanifest.json&amp;query=%24.version&amp;label=extension&amp;color=blue" alt="Extension version from extension/manifest.json"></a>
  <a href="extension/manifest.json"><img src="https://img.shields.io/badge/Manifest-V3-blue.svg" alt="Manifest V3"></a>
  <a href="#quick-start"><img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg" alt="Windows, macOS, Linux"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Unlicense-blue.svg" alt="License: Unlicense"></a>
</p>

Someone sends you a forty-minute video. You do not have forty minutes, and you are not sure you should believe it.

YouTube to Claude Summary is a Chromium browser extension that reads the video's captions, hands them to Claude (or Gemini, or Codex), and gets back 5 or 10 bullets that follow the creator's argument. Each bullet ends in a fact-check verdict. Prefer your own questions? A custom prompt replaces the instructions, verdicts included. You choose the model, Claude by default, and where it opens: the website, the desktop app, a terminal, a Herdr tab, or your editor.

## Features

- **A point of view, not a fact dump.** Bullet 1 is the creator's point and why they made the video. Each later bullet says what it does for that point. The last says what they want you to take away or do.
- **A verdict on every bullet.** `[Accurate: source]`, `[Inaccurate: what is true, source]`, `[Disputed: the disagreement, source]`, `[Unverified]` or `[No claim]`, plus a last line that says whether Claude searched the web or answered from memory.
- **Three models.** Claude is the default. **Gemini** runs through the Antigravity CLI (`agy`, or the Gemini CLI) or gemini.google.com. **Codex** runs through the Codex CLI, the Codex desktop app or chatgpt.com. Each model remembers its own "Opens in" choice.
- **Every place you work.** The website, the desktop app, a terminal, a Herdr tab (Herdr is a separate terminal tool; skip it if you do not use it), or your editor: each editor the helper finds is its own choice (VS Code, Cursor, Windsurf, any other VS Code-based editor, and T3 Code), and the ones that already have the model's extension go to the top.
- **Your prompt, if you want it.** **Custom** swaps your own instructions in wherever it opens.
- **One shortcut.** **Alt+Shift+Y** summarizes the current video with the last choices you made in the popup.
- **Nothing to pip-install.** The helper is Python's standard library only, and it cleans up the transcripts it saved once they are older than 14 days.
- **Runs where you do.** Windows, macOS and Linux; Chrome, Brave, Edge, Chromium and Vivaldi, plus Arc on macOS. Other Chromium browsers can use Web (see [SETUP.md](SETUP.md)).

## Quick start

Setting it up for someone else, or having Claude do it? Hand the agent [SETUP.md](SETUP.md): it covers every supported browser on macOS, Windows and Linux, and says which steps need a person.

```sh
git clone https://github.com/ChrisPachulski/youtube-summary.git
cd youtube-summary
python3 install.py        # Windows: py install.py
```

1. **Register the helper** with the command above, from a terminal where the CLIs you use work (`claude`, `agy` or `gemini`, `codex`, `herdr`). The helper is a small Python program that lets the browser see which of them exist. It needs Python 3.9 or newer. Only using the **Web** choice? Skip this step.
2. **Load the extension.** Open `chrome://extensions` (`brave://extensions` in Brave), turn on **Developer mode**, click **Load unpacked**, pick the `extension` folder, then restart the browser once.
3. **Summarize.** Open a YouTube video, click the extension icon, pick **5**, **10** or **Custom**, pick the model and where it opens, click **Summarize**.

<p align="center"><img src=".github/assets/popup.png" width="320" alt="The extension popup: 10 bullets selected, Model set to Claude (Anthropic), Version Sonnet, Effort High, Opens in set to Code (terminal), the line Model: Sonnet · High effort, a Summarize button and the Alt+Shift+Y shortcut"></p>
<!-- popup.png: a real render of extension/popup.html, popup.css and popup.js in Brave at 2x, with the chrome.* APIs stubbed (helper found; Herdr not running; Sonnet and High picked; sample tab title). Choices this machine cannot use show as "unavailable" inside the open dropdown, which a headless render cannot draw. The header icon was later redrawn in place from extension/icons/icon32.png at the same 40 px. -->

What comes back, in the shape the default instructions ask for:

```text
<video title> - <channel>
- <the point the creator is making, and why> [Unverified]
- <a reason or piece of evidence the video gives> [Accurate: source]
- <what the video says, and what it does for that point> [Accurate: source]
- <another claim from the video> [Disputed: the disagreement, source]
- <what the creator wants you to take away or do> [No claim]
Checked with web search.
```

The full install (macOS loader script, Linux flag file, the Claude Code trust prompt) is under [Reference](#reference).

## Models

The **Model** dropdown picks who writes the summary: Claude (Anthropic), Gemini (Google) or Codex (OpenAI). Claude is the default; the choice is remembered, and so is each model's own "Opens in" choice.

**Version** and **Effort** pick the exact model and how hard it thinks; **Default** leaves both to the tool. Each model remembers its own pair. The line under **Opens in** says what that choice will run, and names any part a route cannot take:

| Route | Model | Effort |
|---|---|---|
| Code, Herdr, Rex | `--model` / `--effort` (Claude Code), `-m` / `-c model_reasoning_effort` (Codex), `--model` / `--effort` (Antigravity); the Gemini CLI keeps the model set in its own settings | same, except the Gemini CLI, which has no effort setting |
| Web | claude.ai: `?model=` in the link; chatgpt.com and gemini.google.com: picked in the site's own model menu before the transcript is sent | claude.ai: its Effort menu; chatgpt.com: its Power slider; gemini.google.com has no effort setting |
| App | Claude app: `model=` in its `claude://` link; Codex app: `-m` on the `codex exec` run behind it; Antigravity app: its own menu only | Claude app and Antigravity app: their own menu only; Codex app: `-c model_reasoning_effort` on the same run |
| Editors, T3 Code | their own model menu | their own effort menu |

The lists come from the tools themselves when the helper finds them: Codex's `~/.codex/models_cache.json` and `agy models` (cached for a day). Claude uses the aliases Claude Code knows (Fable, Opus, Sonnet, Haiku), and the Claude app link gets the full id claude.ai's own menu last showed. A website or app keeps the model you pick there for your next chat too, as it would if you picked it by hand.

With both left at **Default**, the line shows what each tool is set to: the model in Claude Code (`model` in `~/.claude/settings.json`, or `ANTHROPIC_MODEL`; effort from `effortLevel` or `CLAUDE_CODE_EFFORT_LEVEL`), in Codex (`model` and `model_reasoning_effort` in `~/.codex/config.toml`), or in the Gemini CLI settings. Antigravity keeps no readable setting; its default is the first model `agy models` lists, which the popup shows (or, before that list is first fetched, the model Antigravity's log says it last used). Web, App and T3 Code use whatever is picked on the site or in the app.

| Model | Web | App | Code / CLI, Herdr and Rex | IDE |
|---|---|---|---|---|
| **Claude** | claude.ai | Claude desktop app | Claude Code (`claude`) | each VS Code-based editor with the Claude Code extension (prompt filled in); T3 Code (prompt on the clipboard) |
| **Gemini** | gemini.google.com | Antigravity desktop app (`antigravity://open` fills in the prompt; on macOS the helper presses Enter) | Antigravity CLI (`agy -i`), else Gemini CLI (`gemini -i`) | none |
| **Codex** | chatgpt.com | Codex desktop app: the helper runs `codex exec` in the background, then opens the finished thread (`codex://threads/<id>`) | Codex CLI (`codex`) | each VS Code-based editor with OpenAI's Codex extension (its Codex panel opens; prompt on the clipboard); T3 Code (prompt on the clipboard) |

The CLIs, both agent apps and Herdr get a prompt that points at the transcript file the helper saved, so a long video never has to fit in a link. The Codex app's link can only fill in a prompt, so the helper sends it itself: a read-only `codex exec` run in `~/.yt-summary` without your Codex hooks, whose thread the app then opens with the summary in it and room to reply. Antigravity's app keeps its conversations apart from the `agy` CLI and its link cannot send, so on macOS the helper starts the conversation through the app's own local server, in the model and effort you picked, and lets it read that one transcript file without asking. Then it opens the app on that conversation by pressing its sidebar link through macOS Accessibility: from the helper itself when your browser has Accessibility, otherwise from Terminal in the background, which the browser loader below already needs to have it. Without either, the conversation is the newest one in the app's sidebar. If that fails, or off macOS, the link fills the prompt in for you to send, and it adds to any draft already in the app's message box. The rest of this page describes Claude's doors; the others work the same way.

## Opens in

Same summary, five doors. Web is the default, because it needs nothing.

| Choice | Needs | Summary opens in |
|---|---|---|
| **Herdr** | Claude Code and a running Herdr server | a new tab named `YT: <video title>` (title cut to 40 characters), running Claude Code, in one Herdr workspace named `YouTube summaries` that every summary shares (made on first use) |
| **Rex** | the model's CLI and a running Rex server ([Rex](https://www.superlogical.com/rex), Superlogical's terminal for coding agents) | a new window named `YT: <video title>` running the model's CLI, in one Rex session named `YouTube summaries` that every summary shares (made on first use) |
| **Code** | Claude Code | a new terminal window running Claude Code |
| **App** | the Claude desktop app | a new chat in the app with the message filled in: press Enter. When the message is too long for the app's link (the app keeps about 14,000 characters), the video details and transcript go on the clipboard instead: press Cmd+V (macOS) or Ctrl+V after the filled-in instructions, then Enter |
| **An editor, by name** (VS Code, Cursor, Windsurf, …) | that editor with Anthropic's Claude Code extension | a new Claude Code tab in the focused window with the prompt filled in: press Enter |
| **T3 Code** | T3 Code and Claude Code | T3 Code comes to the front with the prompt on the clipboard: start a thread, paste, press Enter (T3 Code's links cannot carry a prompt) |
| **Web** | nothing | a new claude.ai conversation in the browser |

The dropdown lists the editors ready for the chosen model first, then Web (claude.ai), App (Claude desktop), Code (terminal), Herdr and Rex, then any editor that is installed but lacks the model's extension (disabled, with what to install). The helper finds VS Code and its forks from each app's own `product.json`, so a fork it has never heard of still shows up under its own name. Web is the default until you pick another one. Choices this machine cannot use are disabled and marked "unavailable"; hover over one for the reason. If your stored choice stops working (for example Herdr is not running), the popup shows Web and says why. The choice is stored per browser profile on each machine, and the keyboard shortcut uses it. If the chosen route fails, the summary falls back to claude.ai.

## How it works

A browser extension cannot see your computer, so a small helper does the looking, and the launching: it saves the transcript and opens the terminal, app, editor or Herdr tab. Web needs no helper at all.

```mermaid
%%{init: {"flowchart": {"defaultRenderer": "elk"}} }%%
graph TD
    yt[/"YouTube video"/]:::source
    ytjs["content/youtube.js"]:::step
    prompt["prompt.js"]:::step
    bg["background.js"]:::step
    helper{{"native_host detect"}}:::helper
    pick{"Stored choice usable?"}:::decision
    web["Web: claude.ai, gemini.google.com or chatgpt.com"]:::route
    app["App: claude:// or codex:// link"]:::route
    file[("transcripts/date_time_videoId.md")]:::store
    code["Code: terminal window"]:::route
    herdr["Herdr: tab in YouTube summaries"]:::route
    ide["IDE: editor URI link"]:::route

    yt -->|"captions, else the Show transcript panel"| ytjs
    ytjs -->|"transcript text"| bg
    prompt -->|"5, 10 or Custom instructions"| bg
    bg -->|"asks what this machine has"| helper
    helper -->|"CLIs, herdr, apps, editors found"| pick
    pick -->|"Web, or choice unusable"| web
    pick -->|"App"| app
    pick -->|"Code, Herdr, IDE"| file
    file --> code
    file --> herdr
    file --> ide

    classDef source    fill:#2a4858,stroke:#00f0ff,color:#e0e0e0
    classDef step      fill:#1a1a2a,stroke:#8888cc,color:#c0c0c0
    classDef helper    fill:#3a3a1a,stroke:#ffcc00,color:#e0e0e0
    classDef decision  fill:#3a2a4a,stroke:#ff00aa,color:#e0e0e0
    classDef store     fill:#2a1a1a,stroke:#ff4444,color:#c0c0c0
    classDef route     fill:#1a3a2a,stroke:#00ff88,color:#e0e0e0
```

<details>
<summary><b>How it works, route by route</b></summary>

- **Transcript.** The extension asks YouTube's player API for the caption tracks as the iOS app, then as the Android VR app. Those caption links work without the token YouTube's web player now needs. If both fail, it opens the video's own **Show transcript** panel and reads it. It prefers manual captions in your browser language, then auto-generated ones, then any language. Claude writes the summary in English either way.
- **Point of view.** The default instructions tell Claude the video makes a point, not only a list of facts: bullet 1 gives the creator's point and why they made the video, each later bullet says what it does for that point (a reason, evidence, a turn), and the last bullet gives what the creator wants the viewer to take away or do. Bullets run up to 20 words so they can carry that link. A custom prompt saved before 1.4.0 keeps its old wording until you click **Reset to default**.
- **Fact check.** The default instructions have Claude write the bullets from the transcript alone, so they report what the video says, then check each bullet against sources outside the video. Each bullet ends with one verdict: `[Accurate: source]`, `[Inaccurate: what is true, source]`, `[Disputed: the disagreement, source]`, `[Unverified]` or `[No claim]` (an opinion, a prediction, a personal story or an instruction). The last line reads "Checked with web search." or "Checked from memory, no web search.", so you can tell how much weight the verdicts carry. Claude Code searches the web by itself. On claude.ai and in the app, Claude searches when web search is available to your account ([Anthropic's help page](https://support.claude.com/en/articles/10684626-enable-and-use-web-search)). **Custom** starts from the same text; a custom prompt you saved before 1.3.0 keeps its old wording until you click **Reset to default**.
- **Detection.** A browser extension cannot see local programs, so `install.py` registers a small native messaging helper (`native_host/`, Python standard library only). The extension asks it, each time it checks where a summary can open, whether `claude` exists and whether `herdr status` reports a running server. The helper also searches the usual install folders, because a browser-launched process may have a shorter `PATH` than your terminal.
- **Claude Code route.** The helper saves the transcript to `~/.yt-summary/transcripts/<date>_<time>_<videoId>.md`, with the instructions and video details at the top, then starts Claude Code in `~/.yt-summary` with a one-line prompt pointing at that file.
  - Herdr: finds the workspace labelled `YouTube summaries` (`herdr workspace list`) and runs `herdr tab create --workspace <id> --label "YT: <title>" --focus`; if there is none, `herdr workspace create --label "YouTube summaries" --focus` and its first tab is renamed. Then `herdr agent start --kind claude -- "<prompt>"` in the new tab's pane.
  - Terminal: Terminal.app on macOS; Windows Terminal, or Command Prompt if that is missing, on Windows; on Linux `$TERMINAL`, then the first of x-terminal-emulator, gnome-terminal, konsole, xfce4-terminal, kitty, alacritty, wezterm, foot, tilix, terminator or xterm.
  - If the launch fails, the extension falls back to claude.ai.
- **Claude app route.** The helper opens `claude://claude.ai/new?q=<message>&surface=chat`, the link the app's own macOS "Ask Claude" service uses, with the OS's own URL opener: `open` on macOS, `os.startfile` on Windows, `xdg-open` (or `gio open`) on Linux. The app keeps at most 14,336 characters of `q`, so a longer message sends only the instructions in the link and copies the video details and transcript to the clipboard with the browser's own API (straight from the service worker on Chrome 157 and later, through an offscreen document on older versions). It finds the app by its `claude://` registration: the `claude` key under `HKEY_CLASSES_ROOT` on Windows, `xdg-mime query default x-scheme-handler/claude` on Linux, `Claude.app` (or Spotlight by bundle ID) on macOS. A long paste becomes an attachment in the chat.
- **IDE route.** The helper looks for a folder named `anthropic.claude-code-*` in each editor's extensions folder under your home directory: `~/.vscode/extensions` (VS Code), `~/.cursor/extensions` (Cursor), `~/.windsurf/extensions` (Windsurf), `~/.vscode-insiders/extensions` (VS Code Insiders), `~/.vscode-oss/extensions` (VSCodium), in that order, and uses the first editor that has it. It writes the transcript file like the Claude Code route, then opens `<scheme>://anthropic.claude-code/open?prompt=<one-line prompt>` (`vscode`, `cursor`, `windsurf`, `vscode-insiders` or `vscodium`) with the OS's own URL opener, as the App route does. The prompt points at the transcript by its full path and is filled in, not sent: press Enter in the editor's Claude Code tab. The editor starts first if it is not running. The first time, it asks "Allow 'Claude Code for VS Code' extension to open this URI?": click **Open** (tick **Do not ask me again** to skip it later). Claude Code may also ask permission to read the transcript file because it sits outside the folder you have open. JetBrains editors are not supported: their Claude Code plugin has no link that opens it. Needs helper 1.2.0 or later.
- **claude.ai route.** The extension opens `claude.ai/new`, types the instructions into the message box, pastes the transcript (claude.ai turns a long paste into an attachment), and sends it. If claude.ai first asks you to log in or pass a security check, do that in the same tab. The extension retries whenever the tab moves to a new path, until the request expires after 10 minutes.

</details>

## Reference

Everything below is for when something breaks, or when you want the receipts. Open what you need.

<details>
<summary><b>Install, in full</b></summary>

## Install

Setting it up for someone else, or having Claude do it? Hand the agent [SETUP.md](SETUP.md): it covers every supported browser on macOS, Windows and Linux, and says which steps need a person.

1. Install the helper (needs Python 3.9 or newer; the helper and installer are written to run on macOS's system Python 3.9 and use only the standard library; run it from a terminal where `claude` and `herdr` work):
   <!-- evergreen: unverified - Python 3.9 was not run by the audit; native_host/host_lib.py:25 docstring still says 3.10+ while commit a1bd09a made the code 3.9-compatible -->
   - macOS / Linux: `python3 install.py`
   - Windows: `py install.py`
2. Open `brave://extensions` (or `chrome://extensions`), turn on **Developer mode**, click **Load unpacked**, and pick the `extension` folder.
   On macOS, `tools/load_into_browsers_macos.command` does this for every installed Chrome and Brave: double-click it (Terminal needs Accessibility permission, and the screen must be unlocked). It logs to `~/.yt-summary/load_browsers.log`.
   On Linux with Chromium, you can instead add the folder to the `--load-extension=` line of `~/.config/chromium-flags.conf` (Arch and Omarchy read that file at every start), then restart Chromium.
3. Open a YouTube video, click the extension icon, pick **5**, **10** or **Custom**, pick where it opens, click **Summarize**. Or press **Alt+Shift+Y** (change it at `brave://extensions/shortcuts`); the shortcut uses the last choices made in the popup.

**Custom** shows a text box with the default instructions to edit. Your text replaces the summary instructions on every route; the video details and transcript still follow it. It is saved as you type (up to 2,500 characters, synced with your browser profile). **Reset to default** brings the standard text back.

The first time Claude Code opens, it asks whether you trust the folder `~/.yt-summary`. Say yes once; that folder holds the transcripts this tool writes and the helper's own files (`host/`, `launchers/`, `host.log`).

Skip step 1 only if you will use Web alone: without the helper the extension always uses claude.ai. App and IDE need the helper too, and do not need Claude Code.

</details>

<details>
<summary><b>Housekeeping</b></summary>

## Housekeeping

- **Focus.** The Herdr tab (and its workspace) and the claude.ai tab are opened focused. The terminal window, Claude app and editor are started through the operating system, which decides what comes to the front.
- **14-day retention.** While the helper is in use it cleans up at most once an hour: transcripts older than 14 days are deleted, and Herdr tabs this tool opened are closed after 14 days. Only tabs it recorded (a whole workspace, for records made before tabs were tracked), still carrying their label and not on screen, are closed; closing the last tab closes the `YouTube summaries` workspace too. claude.ai handoff jobs expire after 10 minutes.

</details>

<details>
<summary><b>Files</b></summary>

## Files

| Path | What it is |
|---|---|
| `extension/` | The browser extension (Manifest V3). Load this folder. |
| `extension/prompt.js` | The summary instructions and custom-prompt handling, shared by every route. |
| `extension/offscreen.html`, `offscreen.js` | Copies the Claude app prompt to the clipboard for the service worker. |
| `native_host/` | The helper the browser starts: `yt_claude_host.py` (entry), `host_lib.py` (functions). |
| `install.py`, `install_lib.py` | Installs and registers the helper; `--uninstall` removes it. |
| `tools/load_into_browsers_macos.command` | macOS: loads the extension into each installed Chrome and Brave by driving their extensions page. |
| `tools/finish_browser_setup_macos.sh` | macOS: `--install` adds a launchd job that retries the loader while the screen is unlocked (at most every 10 minutes, once a day after an Accessibility failure), then removes itself once Chrome and Brave in /Applications have the extension in their last-used profile, or after 14 days. |
| `tools/make_icons.py` | Makes the icons from `tools/icon_source.png` and, for the 16 and 32 px toolbar sizes, `tools/icon_small_source.png`; each is a render of the `.svg` beside it (needs Pillow). |
| `tests/` | `pytest tests` for the helper and installer; `node --test tests/extension.test.mjs` for the extension. |

`install.py` copies the helper into `~/.yt-summary/host/` and registers it for every supported browser it finds (the list is in [SETUP.md](SETUP.md)): manifest files under each browser's `NativeMessagingHosts` folder on macOS and Linux, `HKEY_CURRENT_USER` registry keys on Windows. The extension ID is fixed by the `key` in `extension/manifest.json` (`iieedpeopdmggmgeobnfgdifnednfhaa`), so the registration works on every machine without editing anything.

</details>

<details>
<summary><b>Troubleshooting</b></summary>

## Troubleshooting

- **Popup says it opens in claude.ai although Claude Code is installed.** Hover over a disabled dropdown choice for the helper's error. Re-run `install.py`, then restart the browser.
- **Popup says "Helper is out of date".** The extension updated but the helper copy in `~/.yt-summary/host` did not: run `install.py` again. Until then the routes the old helper cannot report are disabled (App before helper 1.1.0, IDE before 1.2.0), and a stored choice the old helper still reports (Code, Herdr, App on 1.1.0) stays selected.
- **Check the helper by hand:** `~/.yt-summary/host/yt_claude_host.sh --self-test` (Windows: `%USERPROFILE%\.yt-summary\host\yt_claude_host.bat --self-test`) prints what it detects. Errors go to `~/.yt-summary/host.log`.
- **Changed the extension's files (or pulled an update)?** Nothing to do: every 5 minutes the extension compares its code files with what it loaded and, if they changed, reloads itself once no summary or claude.ai handoff is pending. On Linux it never reloads itself: restart the browser after an update.
- **"No transcript found"** means neither YouTube's player API nor the transcript panel gave a transcript. The message in brackets says why (no captions, an HTTP error, the panel did not load).
- **A different terminal on Linux:** set `TERMINAL` in the environment the browser starts with.

</details>

<details>
<summary><b>Uninstall</b></summary>

## Uninstall

`python3 install.py --uninstall` (Windows: `py install.py --uninstall`), then remove the extension from the extensions page. Transcripts stay in `~/.yt-summary/transcripts/` until you delete that folder.

</details>

<details>
<summary><b>Development</b></summary>

## Development

- Tests: `python -m pytest tests -q` and `node --test tests/extension.test.mjs`.
- To force the claude.ai route on a machine that has Claude Code, run this in the extension's service worker console: `chrome.storage.local.set({forceRoute: 'browser'})`. Undo it with `chrome.storage.local.remove('forceRoute')`.

</details>

## License

[The Unlicense](LICENSE): public domain. Copy it, change it, ship it.
