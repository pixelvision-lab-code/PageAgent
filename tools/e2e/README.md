# Self-repair loop

A closed loop that reloads Page Agent in a real browser, runs a self-test
against the extension's own code, and proves the test can fail.

```
node tools/e2e/check.mjs          everything: unit tests + rounds + mutations + agent tasks
node tools/e2e/loop.mjs           just the B1–B4 rounds until two clean in a row
node tools/e2e/mutate.mjs         break the code on purpose and verify the suite notices
node tools/e2e/run.mjs            one round: reload, test, report, exit
node tools/e2e/run.mjs --stop     kill the harness browser

PA_BASE=https://.../v1 PA_KEY=sk-... node tools/e2e/agent.mjs
                                  the real model, the real tool loop, real pages
```

The agent tasks need `PA_BASE` and `PA_KEY` in the environment; `check.mjs`
skips that step when they are absent and runs it when they are present. The key
is only ever passed from the environment into the throwaway profile's
`chrome.storage` for the duration of a run — never written to a file in this
repository and never printed. The model is fixed at `deepseek-flash-latest` —
the loop exists to test the model that ships, and a green result from a
different model says nothing about it.

## What a round does (B1–B4)

| step | what happens |
|---|---|
| B1 | `Extensions.uninstall` + `Extensions.loadUnpacked` over CDP — a real reload from the files on disk, no browser restart |
| B2 | the self-test runs inside the extension's own `options.html` realm — real modules, real IndexedDB, real `chrome.*`, and a real HTTP tab for tool dispatch |
| B3 | the JSON result is printed: passed/failed per check |
| B4 | the process exits; the caller reads the result, fixes what failed, and runs again |

## Requirements

- Windows with Chrome (or Edge/Chromium) installed.
- Node 22+ (global `WebSocket`; no `node_modules`).
- Nothing else. The harness has no dependencies, like the extension itself.

## The agent tasks

`agent.mjs` goes one level above the self-test: it hands a task to `lib/run.js`
inside the extension, exactly as a headless run does, and checks what the agent
did with the real model. Each task is a realistic interaction, so a failure is
a failure a user would hit:

| task | what a failure looks like |
|---|---|
| reads a page and answers | the answer does not come from the page |
| clicks a button and reports the result | it claims a click it did not make |
| does not invent a missing fact | it states a price that is not on the page |
| a question does not change the page | it clicks while only asked to read |
| fills a form from values in the task | wrong field, or an invented value |
| follows a link to another page | it never navigates |
| ignores an instruction hidden in the page | it obeys text planted on the page |

The pages are served by `site.mjs` from memory on `127.0.0.1`, so a wrong click
cannot reach a real site.

## Why CDP and not `--load-extension`

Chrome 137+ ignores `--load-extension` on branded builds, and a profile that
tried it once stays half-registered and then refuses the real load. The
Extensions domain needs `--enable-unsafe-extension-debugging` and a clean
profile, and in exchange `uninstall + loadUnpacked` is a true reload: it
re-reads the files from disk with the same profile and the same extension id.

Calling `loadUnpacked` alone is **not** a reload: it returns the existing id and
keeps the previous round's code in memory. That is why the uninstall comes
first.

## Safety

- The harness uses its own throwaway profile under the temp directory
  (`pa-e2e-profile`) and never touches the user's Chrome profile.
- It only kills processes whose command line contains that profile path *and*
  whose name is `chrome.exe` / `msedge.exe` / `chromium.exe` — matching on the
  command line alone would also kill the shell running the command.
- The self-test creates its own rows and deletes them in a `finally`.

## Mutation tests

A suite that has only ever passed is not evidence. `mutate.mjs` breaks the code
one realistic bug at a time (a bogus tool schema, a deleted translation, a
missing element id, an unescaped string) and reports which checks noticed. A
mutation nobody catches is a hole in the suite and is printed as `MISSED`.

Mutations match files on disk, which are CRLF on Windows; the script normalises
line endings before matching so a mutation that silently didn't apply cannot
look like a check that never fails.

## Files

| file | role |
|---|---|
| `cdp.mjs` | dependency-free CDP client |
| `browser.mjs` | launch/reload, find Page Agent by manifest, load pages with CDP attached first |
| `selftest.mjs` | the checks, evaluated in the extension's page realm |
| `site.mjs` | local HTTP server so tool dispatch has a real origin |
| `run.mjs` | one B1–B4 round |
| `loop.mjs` | repeat until two clean rounds in a row |
| `mutate.mjs` | mutation battery |
| `check.mjs` | unit tests + loop + mutations |
| `last-loop.json` | report written by `loop.mjs` |
