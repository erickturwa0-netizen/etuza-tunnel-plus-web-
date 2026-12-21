import test from "node:test";
import assert from "node:assert/strict";
import { GROUP_ACTIONS, createPolicyContext } from "../src/policy.mjs";
import { runGroupActionPolicyGraph } from "../src/group-agent-graph.mjs";

test("LangGraph denies actions when Emergency Stop is active", async () => {
  const result = await runGroupActionPolicyGraph(
    GROUP_ACTIONS.SET_GROUP_NAME,
    createPolicyContext({
      emergencyStop: true,
      ownerApproval: true,
      groupAllowlisted: true,
      botIsAdmin: true,
    }),
  );
  assert.equal(result.status, "denied");
  assert.equal(result.reason, "emergency_stop_enabled");
});

test("LangGraph denies actions outside the group allowlist", async () => {
  const result = await runGroupActionPolicyGraph(
    GROUP_ACTIONS.ADD_PARTICIPANT,
    createPolicyContext({
      ownerApproval: true,
      groupAllowlisted: false,
      botIsAdmin: true,
    }),
  );
  assert.equal(result.status, "denied");
  assert.equal(result.reason, "group_not_allowlisted");
});

test("LangGraph requires owner approval before an action can proceed", async () => {
  const result = await runGroupActionPolicyGraph(
    GROUP_ACTIONS.REMOVE_PARTICIPANT,
    createPolicyContext({
      ownerApproval: false,
      groupAllowlisted: true,
      botIsAdmin: true,
    }),
  );
  assert.equal(result.status, "approval_required");
  assert.equal(result.reason, "owner_confirmation_required");
});

test("LangGraph reaches ready only after all checks pass", async () => {
  const result = await runGroupActionPolicyGraph(
    GROUP_ACTIONS.SET_ANNOUNCEMENT_ONLY,
    createPolicyContext({
      ownerApproval: true,
      groupAllowlisted: true,
      botIsAdmin: true,
    }),
  );
  assert.equal(result.status, "ready_after_owner_approval");
  assert.equal(result.policyDecision.decision, "ready_after_approval");
});
