# take-the-wheel

- Test (same as CI): `for f in setup.mjs runner/*.mjs runner/lab/*.mjs runner/bin/* test/*.mjs extension/*.js; do node --check "$f"; done && bash -n scripts/mac-cd.sh && npm test`
- Restart the runner on this Mac: `launchctl kickstart -k gui/$(id -u)/com.takethewheel.runner` (installed by `setup.mjs`, logs in `~/.take-the-wheel/runner.log`).
- Other Macs deploy themselves: `com.takethewheel.deploy` runs `scripts/mac-cd.sh` every minute and fast-forwards to `main` once the workflow named `CI` passes (idle runner, clean checkout only). Deploy = commit + push. Keep the workflow name `CI`. The deploy also tells the extension to reload itself.
- Runner HTTP API on `localhost:19826`, bearer token in `runner/.token`. The side panel only talks to the runner on its own machine.
- Browser stack: agent -> `ttw` (`runner/bin/ttw`) -> runner `POST /browser` (`runner/browser.mjs`: site/plan/upload/login policy) -> long poll -> `extension/engine.js` (chrome.debugger) + `extension/page.js` (in-page library). A new command = an entry in engine.js ACT/READ/RUN, one in ttw COMMANDS, a line in `runner/agent-prompt.md`, a check in `test/engine-e2e.mjs`; if it acts on the page, also `ACTS` in browser.mjs and `TTW_RAW` in guard.mjs.
- Browser changes: run `node test/engine-e2e.mjs` (free, throwaway Chromium). Panel/run changes: `node test/panel-e2e.mjs` (~$0.20).
- `TTW_PORT` and `TTW_HOME` give a second, isolated runner.
- opencli is only used by lab mode. opencli 2.x: every call is `opencli browser --session <s> <cmd>`; `eval` output is wrapped as `{"ok":true,"data":…}` (unwrap with `evalJs` in labctl).
- Local vision and the local agent model = oMLX, at `http://localhost:8000/v1`, model `gemma-4-12B-it-oQ4e-mtp`. Env: `LABCTL_VISION_URL`, `LABCTL_VISION_MODEL`, `LABCTL_VISION_KEY` (falls back to `~/.omlx/settings.json` auth.api_key). Per-machine overrides go in `~/.take-the-wheel/env`.
- The vision defaults are duplicated in `runner/runner.mjs` and `runner/lab/labctl.mjs`; keep them in sync.
- Local model ("Gemma 12B (local)"): keep `MAX_THINKING_TOKENS=0` (thinking breaks oMLX's prefix cache, so every turn re-reads the whole conversation). It may only act through `ttw do`/`ttw fill` (guard `ttwActs`).
- Testing `ttw do` from a shell: run each call in its own shell (`bash -c '…; true'`), since ttw refuses a second advance from the same parent pid.
- Limits belong to the user, not the code: blocked sites start empty (`~/.take-the-wheel/blocked-sites.json`), permission mode `full` never asks. Saved logins live in the Keychain (`runner/secrets.mjs`); never log their values.
- Providers: `claude` login, `bedrock`, or an id from `~/.take-the-wheel/providers.json` (key = secret `_p_<id>`). `api: 'openai'` ones go through `runner/openai.mjs`: the agent's claude talks to `/llm/<id>/v1/messages` on the runner, which translates. Model reasoning stays in the translator (as `thinking` it would leave unsigned blocks in the conversation, which Claude rejects after a switch back). The runner writes `extension/token.json` (gitignored) so the panel pairs itself.
- MCP for other agents: `runner/mcp.mjs`, served by the runner at `/mcp` (tasks) and `/mcp/full` (plus raw `ttw` commands). Runs it starts have `source: 'mcp'`. Secret questions and permission mode `full` stay panel-only on purpose: the caller may have read a hostile page.
- A damaged `blocked-sites.json` stops the runner (fail closed). Changes to the site lists are logged to `runner.log`.
- Programs that follow a run (the assistant in `~/dev/agents/mcp`, `browser_agent.py`): `POST /start`, `GET /runs/<id>` (steps, question, result), `GET /runs/<id>/frame` (live picture), `POST /answer`, `POST /stop`. Keep these stable.
