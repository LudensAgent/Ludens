/**
 * Stable ContextPromptSource for a composition Session.
 *
 * The system prompt places the operator-provided identity first, then stable
 * evidence and output rules, and closes with the autonomy statement. It never
 * contains skill catalogs, knowledge bodies, observations, goals or execution
 * facts. `runtimeInstructions` carries only the small profile-varying note
 * required by F1 section 2.5.
 */

import type {
  ContextPromptInput,
  ContextPromptSource,
} from "@ludens/core/context";

const STABLE_SYSTEM_PROMPT = [
  "Evidence rules:",
  "- Distinguish request acceptance, execution start, execution completion, observed state change, and goal completion.",
  "- A successful function return does not prove that the intended outcome happened.",
  "- Separate external knowledge, direct observation, your own inference, and learned skills.",
  "",
  "Output rules:",
  "- Use only the tools visible in this request.",
  "- When a tool is needed, call it with exact arguments; do not invent identifiers.",
  "- State uncertainty and missing evidence instead of presenting guesses as facts.",
  "",
  "You choose goals, methods, trade-offs, and when to continue, pause, or change direction.",
  "The framework provides capabilities, facts, constraints, and feedback; it does not choose your goals or strategy.",
].join("\n");

export function createCompositionPrompts(
  persona?: string
): ContextPromptSource {
  const trimmedPersona = persona?.trim() ?? "";
  const systemPrompt =
    trimmedPersona.length === 0
      ? STABLE_SYSTEM_PROMPT
      : `Operator-provided identity:\n${trimmedPersona}\n\n${STABLE_SYSTEM_PROMPT}`;
  return {
    systemPrompt(_input: ContextPromptInput): string {
      return systemPrompt;
    },
    runtimeInstructions(input: ContextPromptInput): string {
      return input.profile.mode === "fast"
        ? "Reasoning profile: fast. Use a small number of bounded calls."
        : "Reasoning profile: deliberate. Check dependencies and evidence before dispatch.";
    },
  };
}
