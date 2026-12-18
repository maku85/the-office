import type { Tool } from "./index.ts";
import type { RequestBoard } from "../orchestrator/requests.ts";

/**
 * Given to the manager and every worker. It does nothing but leave a note for
 * the human: nothing is installed or enabled because an agent asked.
 */
export function makeRequestFeature(board: RequestBoard): Tool {
  return {
    name: "request_feature",
    description:
      "Ask the human for something you cannot get yourself: a missing tool, an access or " +
      "a fact only they have, or a change to how the work is done. It only leaves a note: " +
      "carry on without waiting, the answer reaches you later. Use rarely, and only for " +
      "something that would clearly help; give a concrete reason.",
    parameters: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["tool", "access", "info", "process"],
          description:
            "tool = a capability you lack; access = a credential or permission; " +
            "info = a fact or decision only the human has; process = a change to prompts / roles / workflow",
        },
        title: { type: "string", description: "one line, what you would like" },
        why: {
          type: "string",
          description: "what you could not do (or did badly) without it, and what it would change",
        },
      },
      required: ["kind", "title", "why"],
    },
    async run(args, ctx) {
      return board.submit(ctx.agent, args.kind, args.title, args.why);
    },
  };
}
