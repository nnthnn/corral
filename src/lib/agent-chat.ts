import { useStore } from "../store";
import type { Worktree } from "../types";
import { wtId } from "../utils";
import { showInfo } from "./toasts";

/** Hand a prompt to `wt`'s agent and show the Agent tab, for the "add to
 * chat" actions (a failed check's log, PR comments, ask Claude to rebase).
 *
 * Targets the session by id (`submitTo`) rather than "the active terminal":
 * these actions start from other tabs (PR, or Run beside Changes), where the
 * terminal is hidden and has no active id, and the tab switch only takes
 * effect after this returns. Pasting into the active terminal dropped the
 * prompt there. Returns whether it was sent; when there is no agent to send
 * to, says so. */
export async function sendToAgent(
  wt: Worktree,
  prompt: string,
): Promise<boolean> {
  const id = wtId(wt);
  useStore.setState({ activeTab: "agent" });
  const sent = await useStore.getState().sessionMgr?.submitTo(id, prompt);
  if (sent) return true;
  showInfo({
    title: "Start the agent first",
    detail: "Then add it to chat again.",
    subject: id,
  });
  return false;
}
