import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { evaluateGroupAction } from "./policy.mjs";

const GroupActionState = Annotation.Root({
  action: Annotation(),
  policyContext: Annotation(),
  policyDecision: Annotation(),
  status: Annotation(),
  reason: Annotation(),
});

const graph = new StateGraph(GroupActionState)
  .addNode("policy", (state) => {
    const decision = evaluateGroupAction(
      state.action,
      state.policyContext || {},
    );
    return {
      policyDecision: decision,
      reason: decision.reason,
    };
  })
  .addNode("blocked", (state) => ({
    status: "denied",
    reason: state.reason || "policy_denied",
  }))
  .addNode("approval_required", (state) => ({
    status: "approval_required",
    reason: state.reason || "owner_confirmation_required",
  }))
  .addNode("ready", () => ({
    status: "ready_after_owner_approval",
  }))
  .addConditionalEdges("policy", (state) => {
    const decision = state.policyDecision?.decision;
    if (decision === "deny") return "blocked";
    if (decision === "approval_required") return "approval_required";
    if (decision === "ready_after_approval") return "ready";
    return "blocked";
  })
  .addEdge(START, "policy")
  .addEdge("blocked", END)
  .addEdge("approval_required", END)
  .addEdge("ready", END)
  .compile();

/**
 * This graph only decides whether a requested action may proceed.
 * It never performs WhatsApp network calls itself.
 */
export async function runGroupActionPolicyGraph(action, policyContext) {
  return graph.invoke({ action, policyContext });
}
