/** Shared WhatsApp group policy gate. This module has no network side effects. */
export const GROUP_ACTIONS = Object.freeze({
  ADD_PARTICIPANT: "add_participant",
  REMOVE_PARTICIPANT: "remove_participant",
  SET_GROUP_NAME: "set_subject",
  SET_GROUP_DESCRIPTION: "set_description",
  SET_ANNOUNCEMENT_ONLY: "set_announcement_only",
  SET_INFO_EDIT_ADMINS_ONLY: "set_info_admins_only",
});

export function createPolicyContext({
  emergencyStop = false,
  ownerApproval = false,
  groupAllowlisted = false,
  botIsAdmin = false,
} = {}) {
  return Object.freeze({
    emergencyStop,
    ownerApproval,
    groupAllowlisted,
    botIsAdmin,
  });
}

/** Returns a decision only; it never performs a WhatsApp action. */
export function evaluateGroupAction(action, context) {
  if (!Object.values(GROUP_ACTIONS).includes(action)) {
    return { decision: "deny", reason: "unknown_action" };
  }
  if (context.emergencyStop) {
    return { decision: "deny", reason: "emergency_stop_enabled" };
  }
  if (!context.groupAllowlisted) {
    return { decision: "deny", reason: "group_not_allowlisted" };
  }
  if (!context.botIsAdmin) {
    return { decision: "deny", reason: "linked_account_must_be_group_admin" };
  }
  if (!context.ownerApproval) {
    return { decision: "approval_required", reason: "owner_confirmation_required" };
  }
  return {
    decision: "ready_after_approval",
    reason: "all_server_policy_checks_passed",
  };
}
