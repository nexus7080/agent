/**
 * Choose an agent and model for a new session.
 *
 * Explicit --agent/--model flags win; saved defaults come next; otherwise an
 * interactive numbered picker backed by GET /agents.
 */

import { createInterface } from "node:readline/promises";

function prompt(question) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return rl.question(question).finally(() => rl.close());
}

async function choose(title, options) {
  if (options.length === 0) throw new Error(`no choices for ${title}`);
  options.forEach((opt, i) => console.error(`  ${i + 1}. ${opt.label}`));
  for (;;) {
    const raw = await prompt(`select ${title} [1-${options.length}]: `);
    const n = Number.parseInt(raw, 10);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1].value;
    console.error(`  (enter a number between 1 and ${options.length})`);
  }
}

export async function pickAgentModel(api, { agent, model, defaultAgent, defaultModel }) {
  const { agents } = await api.getAgents();

  const usable = agents.filter((a) => Array.isArray(a.models) && a.models.length > 0 && !a.error);
  if (usable.length === 0) {
    const reasons = agents.map((a) => `${a.name}: ${a.error ?? "no models"}`).join("; ");
    throw new Error(`no agent has an available model — ${reasons}`);
  }

  let chosenAgent = agent || defaultAgent || null;
  if (chosenAgent && !usable.some((a) => a.name === chosenAgent)) {
    throw new Error(`agent '${chosenAgent}' has no available models`);
  }

  if (!chosenAgent) {
    if (process.stdin.isTTY) {
      chosenAgent = await choose("agent", usable.map((a) => ({ label: `${a.name}${a.usageError ? " (usage unavailable)" : ""}`, value: a.name })));
    } else {
      chosenAgent = usable[0].name;
      console.error(`[agent] defaulting to '${chosenAgent}'`);
    }
  }

  const entry = usable.find((a) => a.name === chosenAgent);
  const modelList = entry.models.map((m) => ({ label: m.id, value: m.id }));

  let chosenModel = model || defaultModel || null;
  if (chosenModel && !modelList.some((m) => m.value === chosenModel)) {
    throw new Error(`model '${chosenModel}' is not served by '${chosenAgent}'; GET /agents lists them`);
  }
  if (!chosenModel) {
    if (process.stdin.isTTY) {
      chosenModel = await choose(`model for ${chosenAgent}`, modelList);
    } else {
      chosenModel = modelList[0].value;
      console.error(`[model] defaulting to '${chosenModel}'`);
    }
  }

  return { agent: chosenAgent, model: chosenModel };
}