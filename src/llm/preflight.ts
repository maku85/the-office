import { config } from "../config.ts";
import { parseSpec } from "./index.ts";

/**
 * Boot-time sanity check of the model setup, so a misconfiguration shows up
 * before the first goal instead of as tasks failing one by one:
 * - a tier overridden by OFFICE_MODEL_<TIER> while a profile is set;
 * - local (Ollama) models in use while Ollama is down or the model isn't pulled.
 * Returns human-readable warnings; never throws.
 */
export async function preflight(
  tiers: Record<string, string>,
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  const warnings: string[] = [];
  for (const o of config.tierOverrides) {
    warnings.push(
      `${o.env}=${o.value} overrides OFFICE_PROFILE=${config.profile} (${o.preset}) for the ${o.tier} tier — remove it to use the profile`,
    );
  }

  // every local model, with the tiers / roles that use it
  const local = new Map<string, string[]>();
  for (const [who, spec] of Object.entries(tiers)) {
    for (const part of spec.split("|").map((s) => s.trim())) {
      if (part && !parseSpec(part)) local.set(part, [...(local.get(part) ?? []), who]);
    }
  }
  if (!local.size) return warnings;

  let names: string[];
  try {
    const res = await fetchFn(`${config.ollamaHost}/api/tags`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { models?: Array<{ name: string }> };
    names = (json.models ?? []).map((m) => m.name);
  } catch (err) {
    const users = [...local.entries()].map(([m, w]) => `${m} (${w.join(", ")})`).join(", ");
    warnings.push(
      `Ollama isn't reachable at ${config.ollamaHost} (${(err as Error).message}) — these local models will fail: ${users}`,
    );
    return warnings;
  }
  for (const [model, who] of local) {
    const pulled = names.includes(model) || names.includes(`${model}:latest`);
    if (!pulled)
      warnings.push(
        `local model ${model} (${who.join(", ")}) isn't pulled — run: ollama pull ${model}`,
      );
  }
  return warnings;
}
