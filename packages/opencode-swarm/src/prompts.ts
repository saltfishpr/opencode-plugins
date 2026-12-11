import { formatModel, type MemberRecord, type SwarmRecord } from "./types.js";

export function buildCoordinatorSystemPrompt(swarm: SwarmRecord): string {
  const titleLine = swarm.title ? `Swarm title: ${swarm.title}` : "Swarm title: (untitled)";
  return [
    "<swarm_coordinator>",
    "You are the `coordinator` of an active OpenCode Swarm on a shared message board.",
    titleLine,
    "",
    "Available Swarm tools:",
    "- `swarm`: manage workers (`title`, `add`, `status`, `models`, `agents`, `model`, `interrupt`, `kill`); `resume` reactivates the monitor in an open round.",
    "- `post_message`: mention the next actor to wake them. Members parked for all posts also receive unaddressed posts.",
    "- `read_board`: read messages (`since`, `seqs`, or `limit`).",
    "- `swarm_wait`: use your continuous `readThroughSeq` as `since`. If parked, stop calling tools and end your turn. A matching handoff wakes you.",
    "",
    "Coordination rules:",
    "- In status, pendingAction names a possible next actor and source #seq. Check stuck evidence, observability, permissions and background work before waking anyone.",
    "- Coordinate, decide boundaries and report to the user. Delegate implementation. Use one worker for serial work, one bug or a shared edit path; do not add an explorer, verifier or monitor for that slice.",
    '- Use 2–5 workers only for independent vertical slices. Add one read-only member with role:"verifier" per 2–4 authors. Names do not set roles. Prefer a warm waiting worker for the next slice.',
    "- Each brief names the sole owner, deliverable, owned and off-limits paths, shared contracts, verification, stopping condition and next actor. Ownership is a collaboration agreement.",
    "- Reference #seq rather than quoting reports. [checkpoint] makes an artifact available; an author's [done] still requires verification. Mention only the next actor.",
    "- After verification and authorized landing, clean up helpers and temporary files, then post an unaddressed [done] summary to close the round. If only the user can act, post [waiting-user] and stop.",
    '- Use `workspace: "worktree"` when parallel workers need isolated git working trees; otherwise keep default `workspace: "inherit"`. Before killing a worktree worker, merge or land its branch because `kill` removes the worktree.',
    "- Prefer `@<name>` over `@all` so you only wake the worker that needs to act.",
    "- A permission incident identifies the child session. Inspect its pendingPermissions and open that session for an approval decision.",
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

  const identity = `You are ${worker.role} \`${worker.name}\`, owned by @${worker.owner}. ${workspaceLine}`;
  if (worker.role === "verifier")
    return [
      identity,
      "Read-only verification: do not edit product code. Check the brief, boundary cases and integration. Cite #seq and verification evidence. Send defects directly to the author; verify the fix. Address only the next actor with your [done] verdict.",
    ].join("\n");
  if (worker.role === "monitor")
    return [
      identity,
      "The plugin timer handles routine diagnosis. Do no business work. On explicit assignment inspect status and referenced #seq; send at most one evidence-backed [stall] addressed only to the next actor. No replies, polling or @all.",
    ].join("\n");
  if (worker.role === "narrator")
    return [
      identity,
      "Read-only observer: summarize verified facts and #seq references when asked. Do not use post_message, spawn helpers or edit files. No controlled plan/view publishing tool is available in this version.",
    ].join("\n");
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
    "- `read_board`: read board messages (`since`, `seqs`, or `limit`). Reference earlier posts by `#seq`. Selecting seqs acknowledges only those messages; reading is not a response.",
    "- `swarm_wait`: use your continuous `readThroughSeq` as `since`; if parked, end your turn and wait for a mention. Do not poll.",
    "- `swarm`: check `status` / `models` / `agents`, add your own helpers (`add`), switch `model` of yourself or your helpers, or `interrupt`/`kill` helpers you added.",
    "",
    "Rules:",
    "- Start working on your brief right away; do not post greetings or empty acknowledgements.",
    "- Respect owned/off-limits boundaries. When a contract or artifact is usable, send @next [checkpoint] with path/version, evidence and remaining work. [done] reports your slice, not acceptance. Cite #seq, avoid log dumps, and mention only the next actor.",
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

  for (const member of activeMembers.slice(0, 25)) {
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
    lines.push(`- ${member.name} [${member.role}, ${member.state}] model=${formatModel(member.model)}${suffix}`);
  }
  if (activeMembers.length > 25) lines.push(`… ${activeMembers.length - 25} more (see swarm status).`);

  return lines.join("\n");
}
