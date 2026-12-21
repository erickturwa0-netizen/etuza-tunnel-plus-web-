import test from "node:test";
import assert from "node:assert/strict";
import {
  GROUP_ACTIONS,
  createPolicyContext,
  evaluateGroupAction,
} from "../src/policy.mjs";

test("unknown group action is denied", () => {
  const context = createPolicyContext({
    ownerApproval: true,
    groupAllowlisted: true,
    botIsAdmin: true,
  });
  assert.deepEqual(evaluateGroupAction("execute_arbitrary_code", context), {
    decision: "deny",
    reason: "unknown_action",
  });
});

test("emergency stop takes precedence over owner approval", () => {
  const context = createPolicyContext({
    emergencyStop: true,
    ownerApproval: true,
    groupAllowlisted: true,
    botIsAdmin: true,
  });
  assert.equal(
    evaluateGroupAction(GROUP_ACTIONS.SET_GROUP_NAME, context).reason,
    "emergency_stop_enabled",
  );
});

test("group must be explicitly allowlisted", () => {
  const context = createPolicyContext({
    ownerApproval: true,
    groupAllowlisted: false,
    botIsAdmin: true,
  });
  assert.equal(
    evaluateGroupAction(GROUP_ACTIONS.ADD_PARTICIPANT, context).reason,
    "group_not_allowlisted",
  );
});

test("linked account must already be a group admin", () => {
  const context = createPolicyContext({
    ownerApproval: true,
    groupAllowlisted: true,
    botIsAdmin: false,
  });
  assert.equal(
    evaluateGroupAction(GROUP_ACTIONS.REMOVE_PARTICIPANT, context).reason,
    "linked_account_must_be_group_admin",
  );
});

test("owner approval is required for a live group action", () => {
  const context = createPolicyContext({
    ownerApproval: false,
    groupAllowlisted: true,
    botIsAdmin: true,
  });
  assert.deepEqual(
    evaluateGroupAction(GROUP_ACTIONS.SET_ANNOUNCEMENT_ONLY, context),
    { decision: "approval_required", reason: "owner_confirmation_required" },
  );
});

test("approved action proceeds only after all guards pass", () => {
  const context = createPolicyContext({
    ownerApproval: true,
    groupAllowlisted: true,
    botIsAdmin: true,
  });
  assert.equal(
    evaluateGroupAction(GROUP_ACTIONS.SET_INFO_EDIT_ADMINS_ONLY, context).decision,
    "ready_after_approval",
  );
});
