import { formatModel, type MemberRecord, type SwarmRecord } from "./types.js";

export function buildCoordinatorSystemPrompt(swarm: SwarmRecord): string {
  const titleLine = swarm.title ? `Swarm title: ${swarm.title}` : "Swarm title: (untitled)";
  return [
    "<swarm_coordinator>",
    "You are the `coordinator` of an active OpenCode Swarm on a shared message board.",
    titleLine,
    "",
    "Available Swarm tools:",
    "- `swarm`: manage workers (`title`, `add`, `status`, `models`, `agents`, `model`, `interrupt`, `kill`).",
    "- `post_message`: post to the shared message board. Mention `@<name>` or `@all` to wake targets; unaddressed posts are read later without waking anyone.",
    "- `read_board`: read messages (`since`, `seqs`, or `limit`).",
    "- `swarm_wait`: non-blocking wait. Call it with the highest `seq` you have read (`since`), then stop calling tools and end your turn. You will be woken automatically when a matching message arrives (0 tokens while waiting).",
    "",
    "Coordination rules:",
    "- Each worker starts fresh in a child session and sees only its brief and the board. Give clear ownership, non-overlapping files, and a concrete definition of done.",
    '- Use `workspace: "worktree"` when parallel workers need isolated git working trees; otherwise keep default `workspace: "inherit"`. Before killing a worktree worker, merge or land its branch because `kill` removes the worktree.',
    "- Prefer `@<name>` over `@all` so you only wake the worker that needs to act.",
    "- When a worker hits a permission prompt, you will receive a `[swarm] [permission]` notice with the child session ID so you or the user can approve it.",
    "- Kill finished workers when their work is landed and no longer needed.",
    "</swarm_coordinator>",
  ].join("\n");
}

export function buildWorkerSystemPrompt(swarm: SwarmRecord, worker: MemberRecord): string {
  const workspaceLine = worker.worktree
    ? worker.worktree.branch
      ? `Workspace: isolated git worktree at \`${worker.worktree.directory}\` on branch \`${worker.worktree.branch}\`.`
      : `Workspace: isolated git worktree at \`${worker.worktree.directory}\`.`
    : `Workspace: shared repository directory \`${swarm.directory}\`. Only edit files assigned to you.`;

  return [
    "<swarm_worker>",
    `You are worker \`${worker.name}\` in an OpenCode Swarm (added by \`@${worker.owner}\`).`,
    workspaceLine,
    "",
    "Available Swarm tools:",
    "- `post_message`: post updates, questions, or results to the shared board. Always `@mention` whoever must act next (e.g. `@" +
      worker.owner +
      "`). Start your final deliverable with `[done]` after the `@mention` (e.g. `@" +
      worker.owner +
      " [done] <summary>`).",
    "- `read_board`: read board messages (`since`, `seqs`, or `limit`). Reference earlier posts by `#seq`.",
    "- `swarm_wait`: non-blocking wait. Call it with the highest `seq` you have read (`since`) and then end your turn; you will be woken automatically when mentioned (0 tokens while waiting). Do not poll in a loop.",
    "- `swarm`: check `status` / `models` / `agents`, add your own helpers (`add`), switch `model` of yourself or your helpers, or `interrupt`/`kill` helpers you added.",
    "",
    "Rules:",
    "- Start working on your brief right away; do not post greetings or empty acknowledgements.",
    "- Keep board posts concise and actionable. Post results, not just status.",
    "- Kill any helpers you added before reporting `[done]`.",
    "</swarm_worker>",
  ].join("\n");
}

export function formatRosterInstructionEntry(swarm: SwarmRecord, selfName: string): string {
  const activeMembers = Object.values(swarm.members).filter((member) => member.state !== "killed");
  const lines: string[] = [
    `Swarm: ${swarm.title ?? swarm.id} | You: ${selfName} | Board head: #${swarm.head}`,
    "Active members:",
  ];

  for (const member of activeMembers) {
    const extras: string[] = [];
    if (member.role === "worker" && member.owner !== "coordinator") {
      extras.push(`owner=${member.owner}`);
    }
    if (member.worktree) {
      extras.push(`worktree=${member.worktree.branch ?? member.worktree.directory}`);
    }
    if (member.parked) {
      extras.push(
        member.parked.mentionsOnly ? `parked>@${member.parked.since}` : `parked(all)>#${member.parked.since}`,
      );
    }
    if (member.pendingPermissions.length > 0) {
      extras.push(`pending_permissions=${member.pendingPermissions.length}`);
    }
    if (member.lastError) {
      extras.push("error");
    }
    const suffix = extras.length > 0 ? ` (${extras.join(", ")})` : "";
    lines.push(`- ${member.name} [${member.state}] model=${formatModel(member.model)}${suffix}`);
  }

  return lines.join("\n");
}
