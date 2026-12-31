// Run Page Agent itself: the real model, the real tool loop, a real page.
//
// The self-test in selftest.mjs exercises modules and tool dispatch. This goes
// one level up: it hands a task to lib/run.js inside the extension, exactly as a
// headless run does, and reports what the agent actually did. That is the only
// way to see the failures a user sees — a tool the model cannot use, a prompt
// that makes it loop, a page it cannot read.
//
// The API key is passed in from the environment by the caller and written to
// chrome.storage inside the throwaway browser profile for the length of the run,
// then restored. It is never written to a file in the repository and never
// printed: a credential baked into a file anyone can read is a leaked one.

/** The settings the agent run uses. Everything except the endpoint and key is
 *  fixed so a run is reproducible; agent mode and Root are on because a run that
 *  cannot act cannot fail in an interesting way. */
const RUN_SETTINGS = {
  agentMode: true,
  advancedCdp: false,
  siteNotes: true,
  followNewTabs: true,
  autoPickFrame: true,
  reasoning: 'off',
  temperature: 0.2,
  maxSteps: 12,
  maxPageChars: 8000,
  requestTimeoutSec: 60,
  sitePolicy: { mode: 'ask', allow: [], deny: [] },
};

/**
 * Build the expression that runs one task.
 *
 * @param {object} opts
 * @param {string} opts.task      what to ask the agent (plain language)
 * @param {string} opts.siteUrl   a page the harness controls
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey    injected here, never persisted by the harness
 * @param {string} opts.model
 */
export function agentRunExpression({ task, siteUrl, baseUrl, apiKey, model }) {
  return `(async () => {
    const run = await import('./lib/run.js');
    const settings = await import('./lib/settings.js');

    const base = await settings.getRawSettings();
    await settings.saveSettings({
      ...${JSON.stringify(RUN_SETTINGS)},
      baseUrl: ${JSON.stringify(baseUrl)},
      apiKey: ${JSON.stringify(apiKey)},
      model: ${JSON.stringify(model)},
    });

    // A tab the harness owns, on a page it serves. The agent works here, so a
    // wrong click or a bad navigation cannot reach a real site.
    const tab = await chrome.tabs.create({ url: ${JSON.stringify(siteUrl)}, active: false });
    await new Promise((r) => setTimeout(r, 700));

    const events = [];
    let result;
    try {
      result = await run.runTask({
        prompt: ${JSON.stringify(task)},
        tabId: tab.id,
        settings: await settings.getSettings(),
        maxSteps: ${RUN_SETTINGS.maxSteps},
        onEvent: (e) => {
          if (e.type === 'tool') events.push({ tool: e.name, ok: e.ok, summary: String(e.summary || '').slice(0, 200) });
          if (e.type === 'assistant' && e.content) events.push({ text: String(e.content).slice(0, 300) });
        },
      });
    } catch (e) {
      result = { ok: false, error: String(e && e.message || e) };
    }

    await chrome.tabs.remove(tab.id).catch(() => {});
    // Put the key back so a screenshot or a later round does not carry it.
    await settings.saveSettings({ baseUrl: base.baseUrl, apiKey: base.apiKey, model: base.model }).catch(() => {});

    return { result, events };
  })()`;
}
