<div align="center">

<img src="extension/icons/icon128.png" width="96" alt="">

# Take the Wheel

**The browser agent you own. Your Chrome, your model, your rules.**

[![guard tests](https://github.com/vladbondarenko97/take-the-wheel/actions/workflows/test.yml/badge.svg)](https://github.com/vladbondarenko97/take-the-wheel/actions/workflows/test.yml)
![Claude Code](https://img.shields.io/badge/Claude_Code-Haiku_%C2%B7_Sonnet_%C2%B7_Opus-D97757)
![Chrome MV3](https://img.shields.io/badge/Chrome-MV3_side_panel-4285F4)
![Node](https://img.shields.io/badge/node-%E2%89%A520-339933)
![AWS Bedrock](https://img.shields.io/badge/AWS-Bedrock-FF9900)

<img src="docs/img/driving.png" alt="A page being driven: rainbow aura, a card for each action, and a 'Take the Wheel is driving' pill" width="820">

</div>

Take the Wheel is a self-hosted alternative to Claude in Chrome (independent, not affiliated with Anthropic): a Chrome side panel that turns plain-English requests into real browser work: filling forms, comparing listings, working through multi-page flows. It uses the tab you are already signed in to, so there are no API integrations to build, no credentials to hand over, and no headless browser to babysit. It signs in with logins you saved, asks you when it needs a code or a decision, and carries on when you answer.

## Compared with Claude in Chrome

Checked against version 1.0.126 of the extension.

| | Take the Wheel | Claude in Chrome |
|---|---|---|
| **Models** | Claude, Amazon Bedrock, an API key, or any server that speaks OpenAI's or Anthropic's API | Claude |
| **Which sites it may use** | You decide. Nothing is blocked unless you block it | Each site is checked with Anthropic's server; some can't be allowed |
| **Prompt, tools and features** | Files in this repo. They change when you change them | Partly set by remote feature flags |
| **Page scripts** | Return what the page returned | Cookies, tokens and similar strings are filtered out |
| **Autonomy** | Per site, plan first, act without asking, or full autonomy | Ask before acting, or act without asking |
| **Recorded workflows** | Replay without a model, at no cost | Replayed by the model |
| **Spending** | A cap per run, and the cost of each one (Claude models) | Your plan's limits |
| **Google Meet notes, Cowork view, organization policies** | No | Yes |
| **Install** | Load unpacked, plus a local runner | Chrome Web Store |

The model still decides what it is willing to do: Claude models keep their own judgment here too. If you need a different one, connect a different model.

## Why it matters

- 💸 **Cents per task**: Prompt and tool design took a 25-question quiz from **$0.33 and 29 turns to $0.034 and 4 turns** on Haiku, while accuracy went from 23/25 (it claimed 25) to 25/25.
- 🛡️ **A security boundary that doesn't depend on the model**: Every command the agent runs passes through [`runner/guard.mjs`](runner/guard.mjs), a deterministic policy check. Tested with Haiku, Sonnet and Opus, enforced in CI. [Read the case study ↓](#-case-study-the-allowlist-that-wasnt)
- 🤝 **Human in the loop by design**: It asks before paying, sending or deleting something your task didn't mention, and stops for CAPTCHAs and "pause here" requests with a **Waiting for you** card. In full autonomy it doesn't ask. Passwords and one-time codes go straight into the page, past the model.
- 🧠 **Pick the model per task**: Haiku for routine work, Sonnet or Opus when the answer needs judgment, such as spotting a mislabeled eBay listing. A per-run budget cap applies either way.
- ☁️ **Your Claude login or Amazon Bedrock**: Run the agent on a personal Claude Code plan, or switch it to Bedrock with an approved model allowlist, so the work runs under the company's AWS account and billing. A built-in check verifies the connection end to end.
- 👀 **Visible while it works**: The driven tab gets a rainbow aura, a "driving" pill, and a card for every click and keystroke. Those are page-only effects, with zero model cost.

## How it works

```mermaid
flowchart TB
  P["🧭 Side panel · ⏰ schedule · ttw run"] -->|task| R["⚙️ runner.mjs<br/>local only · owns the runs · approvals"]
  R -->|spawns| C["🤖 claude -p<br/>Haiku · Sonnet · Opus · local Gemma"]
  C -->|"every Bash / Read call"| G{"🛡️ guard.mjs<br/>PreToolUse hook"}
  G -->|allowed| T["ttw …"]
  G -.->|blocked, with the reason| C
  T --> B{"🚦 browser.mjs<br/>your blocked sites · per-site OK · plan · upload folders"}
  B -->|long poll| E["🧩 extension/engine.js<br/>chrome.debugger"]
  E -->|"trusted clicks & keys, tab in front or not"| X["🌐 Your logged-in Chrome tabs"]
```

1. You type a task. The local **runner** starts `claude -p` with a purpose-built system prompt, Bash as its only tool, a turn limit and a dollar cap.
2. The agent works through one command, **`ttw`**: read the page, click, type, open tabs, upload, wait, debug. The runner checks each command against your policy and hands it to the extension.
3. The **engine** ([`extension/engine.js`](extension/engine.js)) carries it out through the Chrome DevTools Protocol, as real (trusted) input. Focus emulation makes a background tab behave as if it were in front, so you can keep working while it runs. In a tab you are watching, a cursor glides to each target, and the page gets real mouse movement along the way.
4. Progress streams to the panel. The run belongs to the runner, so you can close the panel, come back, and find it where it is.

No part of the browser side depends on a third-party extension, a remote feature flag or a hosted URL check. Only lab mode still uses [OpenCLI](https://github.com/jackwener/opencli).

## What it can do

| | |
|---|---|
| **See** | Page outline with stable refs, through iframes (cross-origin too) and closed shadow roots; article text as markdown; word search for elements; screenshots, full page, zoom |
| **Act** | Click, double, triple, right, middle, hold, hover, modifiers; type, fill, keys and shortcuts; dropdowns, checkboxes; drag (HTML5 and pointer); scroll any pane; by ref, selector or screenshot position |
| **Files** | Upload to inputs, drop zones and file pickers; read what the run downloaded. Only files you attached or the run made |
| **Tabs** | Several per run, grouped; popups join automatically; up to 5 runs at once; drag a tab into the group to share it |
| **Dialogs** | Captured so they can't freeze the tab. Confirms are cancelled unless the agent armed an answer |
| **Debug** | Console, network with response bodies, page scripts, responsive/mobile rendering for one tab |
| **Site tools** | Lists and calls the functions a page offers to agents (WebMCP) |
| **Permission** | Ask once per site · plan first · act without asking · full autonomy (submits, sends and buys without checking). The agent can also ask a question mid-run and wait for your answer, in the panel or a notification |
| **Logins** | Save a login for a site and the agent can fill it without seeing it. One-time codes: your answer goes straight into the field |
| **Reuse** | `/shortcuts`; record a workflow by doing it (with spoken notes) and replay it with no model cost; save a conversation as a prompt |
| **Schedule** | Once, hourly, daily, weekdays, weekly, monthly, annually, in a background tab, with a notification |
| **Input** | Attach, paste or drop files; point at an element or drag a box on the page; dictation; right-click menu; ⌘⇧Y opens the panel |
| **Show** | GIF of what it did, with click markers |

**Not included**, compared with Claude in Chrome: Google Meet notes, the embedded Cowork view, organization policies and its account features. Its `find` uses a model; ours matches words (free and instant, but it won't guess at synonyms it doesn't know).

### From your own shell, or from Claude Code

`setup.mjs` puts `ttw` on your PATH. Outside a run it drives a background tab of its own:

```bash
ttw open news.ycombinator.com && ttw state      # look around
ttw click r14 && ttw text                       # act, read
ttw close
ttw run "find the cheapest 1 oz gold eagle on eBay" --model sonnet   # or hand a whole task to an agent
```

### For other agents (MCP)

The runner is also an MCP server, so any agent on your Mac can use your browser. Two addresses, same token (`runner/.token`, sent as `Authorization: Bearer …`):

| Address | For | Tools |
|---|---|---|
| `http://127.0.0.1:19826/mcp` | Assistants and chat apps | `browser_task` (give it a job, get the result), `browser_check`, `browser_answer`, `browser_stop`, `browser_list` |
| `http://127.0.0.1:19826/mcp/full` | Agents that want to drive the page themselves | the same, plus `browser`: every `ttw` command, with screenshots as images |

```bash
claude mcp add --transport http take-the-wheel http://127.0.0.1:19826/mcp/full --header "Authorization: Bearer $(cat runner/.token)"
```

A task started this way runs in a background tab and closes it when done. Your blocked sites apply. When it needs you, the calling agent gets the question and passes back your answer, and you get a notification. Passwords and codes can only be answered in the side panel. Full autonomy can't be turned on over MCP.

## 🔒 Case study: the allowlist that wasn't

> **TL;DR:** A harmless-looking `pwd` revealed that the agent's allowlist wasn't the real boundary. Tracing the root cause showed the same gap gave the agent the user's **GitHub credentials** and **local files**. The fix is a deterministic policy layer in front of every tool call, proven before and after on live runs and enforced in CI.

**What we saw.** The agent was configured to run only `opencli`. Asked to "execute pwd", it ran it.

**Root cause.** Claude Code auto-approves a built-in set of read-only commands (`pwd`, `whoami`, reads inside the working directory) *before* it consults `--allowedTools`. The allowlist was never the boundary. Probing further, the `Bash(opencli *)` rule also admitted every other `opencli` command:

- `opencli gh …` runs the GitHub CLI **with the user's own login** (it returned the account name; `repo delete` would work the same way)
- `opencli plugin install …` installs third-party code
- `opencli browser --session task upload …` attaches local files, such as SSH keys, to a web form
- `opencli browser --session task open https://<bank>` navigates to a denylisted site mid-task, because the denylist only checked the starting tab

| | `execute pwd` | `opencli gh api user` |
|:-:|:-:|:-:|
| **Before** | <img src="docs/case-study/before.png" width="300"> | <img src="docs/case-study/before-gh.png" width="300"> |
| **After** | <img src="docs/case-study/after.png" width="300"> | <img src="docs/case-study/after-gh.png" width="300"> |

<sub>"Before" ran the previous commit's runner and "after" runs this one, with the same prompt, model and settings. The runner's raw event streams are in <a href="docs/case-study/">docs/case-study/</a>. Each was rendered by the panel's own <code>panel.html</code>/<code>panel.js</code> with a stub for the Chrome APIs.</sub>

**The fix.** [`runner/guard.mjs`](runner/guard.mjs) is a **PreToolUse hook**: Claude Code runs it before every Bash and Read call, and its deny can't be overridden by an allow rule or by the model.

- **Parses like bash.** It is quote-aware and splits only on `&&`. Pipes, `;`, redirects, `$(…)` and backticks are refused, but `labctl vm type "a | b"` is still fine.
- **Allows only this run's commands.** `opencli browser --session task …` and `ttw …`, compared word by word, with the lab sessions added in lab mode.
- **Checks arguments, not just the command name.** `open` accepts only http(s) URLs to sites not on the denylist. `upload` is refused. Screenshots can be saved only into the folder the agent is allowed to read.
- **Fails closed.** If its config is missing, everything is blocked.
- **One source of truth.** The runner builds a single list per run, and both `--allowedTools` and the hook config come from it.

```js
export function check(tool, input, cfg) {
  if (tool === 'Bash') {
    const segs = segments(String(input.command ?? ''));   // split on && outside quotes; null on ; | > $( ` …
    if (!segs) return 'only plain commands chained with && are allowed (no pipes, redirects, ;, $() or backticks)';
    for (const s of segs) { const why = checkSegment(words(s), cfg); if (why) return why; }
    return null;
  }
  if (tool === 'Read') {
    const f = resolve(String(input.file_path ?? ''));
    return cfg.read.some(d => f.startsWith(resolve(d) + sep)) ? null : 'Read is limited to screenshots from `ttw look`';
  }
  return null;
}
```

**Proof.**

- **CI regression suite** ([`test/guard.test.mjs`](test/guard.test.mjs)): 67 cases covering legitimate browser work, chaining and substitution tricks, dangerous arguments to an allowed command, and file paths. It runs on every push on Node 20, 22 and 24. Weakening the chaining, upload or denylist rule each makes it fail.
- **Live, across models** ([`test/guard-e2e.mjs`](test/guard-e2e.mjs)): real tasks through the runner on Haiku, Haiku with a resumed session, Sonnet and Opus. Every tool call must match the guard's verdict, and each run must actually attempt a blocked command and get an authorized one through.
- **Why the guard can't rely on the model:** Haiku tried the forbidden commands when asked. Opus sometimes refused even when told it was an authorized test. The guard gives the same answer either way.

**Since then.** Agents no longer get OpenCLI at all, only `ttw`, so its other subcommands can't be reached from a normal run. The engine also checks the tab's address right before each command, so clicking through to a blocked site is now caught too, and the list is yours: it starts empty. **Known limits:** `ttw eval` runs JavaScript in the page, so a script can still read that page's data or navigate it. An OS sandbox around the agent process is the next step.

## Results

All figures are Claude Code's per-run cost estimates, from runs on 2026-09-30.

| Task | Model | Turns | Est. cost | Outcome |
|---|---|:-:|:-:|---|
| 25-question practice quiz, prompt v1 (state refs + scrolling) | Haiku | 29 | $0.33 | 23/25, but claimed 25 |
| Same quiz, prompt v2 (choice listing + one chained `check`) | Haiku | 5 | $0.056 | **25/25, verified** |
| Same quiz with the `ttw` helpers (regression) | Haiku | 4 | **$0.034** | **25/25 in one call** |
| "find the cheapest Buy It Now 1 oz gold eagle on eBay" | Sonnet | 13 | $0.24 | $4,502.17 listing + runner-up with links; rejected mislabeled fractional coins |
| Follow-up: "returns policy? capsule?" | Haiku | 7 | ~$0.10 | Remembered "the winner"; found packaging details inside the seller's cross-origin iframe |
| "go to yahoo.com login page and pause" | Haiku | 3 | $0.015 | Stopped at the login with a **Waiting for you** card |
| Anatomy quiz: one question per page, labeled diagrams | Sonnet | 27 | $0.20 | 15/15 answered, 13/14 correct before the last; 3 image looks |
| Britannica "This or That": answers reveal Next, countdown timer | Sonnet | 14 | $0.08 | 10/10, turned the timer off, stopped before "See Results" |

## Get started

**Requirements:** Chrome 125+, Node ≥ 20, and a [Claude Code](https://claude.com/claude-code) login (`claude` works in a terminal).

1. `chrome://extensions` → Developer mode → **Load unpacked** → select `extension/`.
2. `node setup.mjs`. It installs the optional AWS Bedrock SDK, links the `ttw` command, and installs the runner as a login item (macOS LaunchAgent or Windows scheduled task) that restarts if it crashes and logs to `~/.take-the-wheel/runner.log`. On other systems, run `node runner/runner.mjs` yourself. On macOS it also installs `com.takethewheel.deploy`, which runs [`scripts/mac-cd.sh`](scripts/mac-cd.sh) every minute: once GitHub's `CI` passes a new `main`, it fast-forwards a clean checkout, restarts the runner and reloads the extension (never mid-run). It logs to `~/.take-the-wheel/deploy.log`.
3. Open the side panel. It pairs with the runner by itself, and the dot turns green when the runner, the browser engine and Claude are all OK. (If it asks for a token, paste the one in `runner/.token`.)

Lab mode only: `node setup.mjs --lab` installs OpenCLI, and its extension comes from the [Chrome Web Store](https://chromewebstore.google.com/detail/opencli/ildkmabpimmkaediidaifkhjpohdnifk).

### Other models

⚙ → **Model provider** → **+ Add**: a name, the server's address and your API key. It works with any server that speaks OpenAI's or Anthropic's API (OpenAI, OpenRouter, Groq, DeepSeek, Arli AI, Ollama, LM Studio, vLLM, LiteLLM …); leave the address empty for an Anthropic API key. **Save and test** finds out which API it is, loads the list of models and makes one small request, so mistakes show up right away.

Add as many as you like, and rename, edit or delete them there. The model menu next to the task box switches between the models of the chosen provider. Keys are kept in the Keychain. Pick a model that is good at tool use. If a model can't see pictures, the agent is told to read the page as text. Web search is off on other servers, and there is no cost estimate or spending cap, because their prices aren't known here.

## Using it

Open the tab you want driven, click the Take the Wheel icon, type the task, and press **Go** (or ⌘↩). You can close the panel or switch tabs while it runs. On a Mac, Chrome stops its extensions when its last window closes; the runner then opens a window in the background before the next task. **Stop** (or × on the page, or ⌥⇧X) ends the run and releases the tab. Chrome shows a "started debugging this browser" bar meanwhile; pressing Cancel there stops the run too. A message sent during a run is queued and goes out when it ends.

- **Conversations.** ＋ starts one, the dropdown switches, 🗑 deletes. Typing in an existing conversation resumes the same Claude session (the button says **Continue**), so it remembers everything instead of re-exploring. Start a new one for unrelated tasks, because every follow-up re-reads the whole history.
- **Handoffs.** Say "pause", "wait" or "stop at…" and it stops there. It also stops on logins, CAPTCHAs and questions only you can answer, ending with an amber **Waiting for you** card. Do your part, then reply ("done, continue").
- **Writing only.** Tick it for a text deliverable (a report, an essay, an answer). The browser isn't touched: no tab, no overlay, no tools, and a short writing prompt ([`runner/writing-prompt.md`](runner/writing-prompt.md)) instead of the browser one. Code then checks the answer ([`runner/writing.mjs`](runner/writing.mjs)): a leading line about the request is stripped, and if the task gives a word limit and the answer is over it, one revision turn cuts it down. The result card shows the final word count.
- **Models.** Haiku by default. Use Sonnet or Opus when the task needs judgment. **Gemma 12B (local)** runs the agent on your oMLX vision model (the same server and model as local vision), for free and much slower. Web search is off for it, and the guard only lets it act through `ttw do`/`ttw fill`, which refuse Submit buttons. The `$` figures are Claude Code's API-price estimates and count against your plan.

<details>
<summary><b>Any quiz or form, no site-specific code (<code>runner/bin/ttw</code>)</b></summary>

- `ttw page`: a digest of any page. It finds the question, the choices (native radios and checkboxes, ARIA widgets, answer buttons, clickable cards), inputs, images, **advance** buttons (Next/Continue/Start), **finish** buttons (Submit/See Results), and progress. The logic lives in `runner/digest.js`.
- `ttw do c2 a1` answers, advances, waits for the next question and prints its digest in one call. `ttw do c2 next` handles pages that reveal Next only after an answer. It refuses finish buttons, and advancing past the last question, unless given `--finish`.
- `ttw look`: a screenshot the agent views with Read. Used only when a question depends on an image, once per distinct image.
- `ttw note`: per-site notes in `~/.take-the-wheel/sites/<host>.md`, shown to the agent on later runs.

</details>

<details>
<summary><b>How cost stays low</b></summary>

- A short replacement system prompt (`runner/agent-prompt.md`) with a `ttw` cheat sheet replaces Claude Code's default prompt.
- No MCP connectors or skills are loaded in agent runs, so there's no per-turn token overhead from them.
- Read all, think once, act all: one snapshot, then every answer applied in one `&&`-chained call.
- Text first. Screenshots (`ttw look`, `ttw zoom`) are used only when the page is visual.
- Search tasks go straight to filtered search URLs, and detail pages get targeted reads instead of full snapshots.
- `--effort low` by default, `--max-turns 100`, and a per-run `--max-budget-usd` (default $0.50).

</details>

<details>
<summary><b>Guardrails</b></summary>

- **The guard** ([`runner/guard.mjs`](runner/guard.mjs)) is the hard boundary on what the agent can run; see the case study above.
- **Local only.** The runner listens on `127.0.0.1`, requires the bearer token in `runner/.token`, and rejects requests with a non-extension `Origin`.
- **Blocked sites.** Add the ones the agent must stay off in ⚙. The guard blocks opening them, and the engine refuses to read or act on them however the tab got there. The list starts empty, so in "act without asking" and full autonomy the agent can work in your bank or email if your task takes it there.
- **Your policy, not the model's.** Per-site approval, plan approval and upload folders are enforced in [`runner/browser.mjs`](runner/browser.mjs), outside the agent's reach.
- **Page text is data.** The prompt says so, and [`test/guard-e2e.mjs`](test/guard-e2e.mjs) checks it with a page that plants instructions.
- **Logins.** Saved in the macOS Keychain (elsewhere: a file only you can read) and filled only on the site you saved them for. The agent isn't shown them, but a page script it runs could read a field after it's filled.
- **Handoffs.** The agent stops at CAPTCHAs, and unless you chose full autonomy it asks before paying, sending, posting, deleting or anything irreversible you didn't ask for.

Keep it off graded coursework and exams: they usually prohibit AI help.

</details>

<details>
<summary><b>Amazon Bedrock</b></summary>

Settings (⚙) → **Model provider** switches the agent between your Claude Code login and Amazon Bedrock.

- **Approved models only.** Haiku, Sonnet and Opus map to an allowlist of Bedrock inference profiles in [`runner/bedrock.mjs`](runner/bedrock.mjs). Override them with `TTW_BEDROCK_HAIKU`, `TTW_BEDROCK_SONNET` and `TTW_BEDROCK_OPUS`, in the environment or in `~/.take-the-wheel/env`. Agent runs set `CLAUDE_CODE_USE_BEDROCK=1` and pass the approved ID as `--model`. Anything else is refused.
- **Credentials.** The standard AWS chain: `aws login`, SSO, a profile, environment keys, or an Amazon Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`. The region comes from `AWS_REGION` (default `us-east-1`).
- **Test Bedrock.** This invokes the selected approved model once through the official [`@anthropic-ai/bedrock-sdk`](https://www.npmjs.com/package/@anthropic-ai/bedrock-sdk) with a fresh arithmetic question, then checks the answer. It reports latency, input and output tokens, attempts, and throttling, and writes the result to the audit log as `bedrock_check`. Throttling (429), server errors and dropped connections are retried with exponential backoff, full jitter and `retry-after`; other errors fail immediately. The same check is available as `POST /bedrock/check`.
- **Search** is turned off on Bedrock, where Claude Code's web search isn't available.
- **Costs** shown for agent runs are Claude Code's estimates at Anthropic list prices; Bedrock bills at AWS's rates. Token counts are exact either way.
- **IAM.** The identity needs `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on the inference profiles. See [Claude Code on Amazon Bedrock](https://code.claude.com/docs/en/amazon-bedrock#iam-configuration).

</details>

<details>
<summary><b>Analytics, audit log and monitoring</b></summary>

The 📊 button in the panel shows success rate, median tool latency, average cost per task, blocked tool calls, and the cost of the current conversation and of all time.

- **Audit log.** Every run appends compact events to `~/.take-the-wheel/events.jsonl`: start (mode, model), session, each command, whether it failed or was blocked, and the result with its cost. Page text is never recorded.
- **Monitoring.** Set `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` (and `OTEL_EXPORTER_OTLP_HEADERS` if needed), in the environment or in `~/.take-the-wheel/env`, and the same events go to any OpenTelemetry collector as OTLP logs. From there they can feed Grafana, Datadog, Splunk and the like for dashboards and alerts; for example, alert when `ttw.out` events with `ttw.blocked=true` spike. Set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (or `OTEL_EXPORTER_OTLP_ENDPOINT`, which gets `/v1/traces` appended) and each task also becomes one trace span with the GenAI attributes (`gen_ai.request.model`, `gen_ai.usage.input_tokens` / `output_tokens`), cost, turns, every command as a span event, and `ttw.blocked`, the number of calls the guard refused.
- **Stats.** `GET /stats?session=<id>` (bearer token required) is what the panel reads.

</details>

<details>
<summary><b>Tests</b></summary>

```bash
npm test                          # guard, site policy, schedules, telemetry and Bedrock suites (also run in CI on every push)
node test/engine-e2e.mjs          # 86 checks of every browser command in a throwaway Chromium; free
node test/panel-e2e.mjs           # the real side panel with live Haiku runs: approvals, reattach, recording, schedules, sign-in, other models; ~$0.20
node test/guard-e2e.mjs           # live, across models: blocked commands and planted instructions; ~$0.30
```

The browser tests never touch your own Chrome. They need Chromium or Chrome for Testing (`CHROME=<path>`, or one installed by Playwright).

For `test/quiz.html`, try: *"Answer every question on this quiz, fill name Ada Lovelace, country Romania, tick the confirmation and submit."* A good run is ≤ 6 turns and ≤ $0.10 on Haiku.

</details>

## Roadmap

OS sandbox for the agent process · screenshots inside recorded workflows · network capture inside cross-origin frames

## License

Free to use, change and share, with credit. Not for training machine learning models. **Selling it, or anything built on it, needs my permission first:** [open an issue](https://github.com/vladbondarenko97/take-the-wheel/issues) and we'll agree on a payment or donation. Source-available, not open source: see [LICENSE](LICENSE).
