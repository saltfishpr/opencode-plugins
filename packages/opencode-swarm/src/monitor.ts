import type { SwarmRuntime } from "./runtime.js";
import {
  isMonitorResume,
  isUnread,
  messageMatchesMember,
  type BoardMessage,
  type IncidentRecord,
  type SwarmRecord,
} from "./types.js";

type Status = ReturnType<SwarmRuntime["getStatus"]>;
type Cause = IncidentRecord["cause"];
export type Alert = Pick<IncidentRecord, "cause" | "target" | "evidence" | "detail">;
export const QUIET_MS = 90_000;
export const ESCALATE_MS = 600_000;
export const DORMANT_MS = 900_000;

export function waitingForUser(swarm: SwarmRecord) {
  const last = [...swarm.messages]
    .reverse()
    .find((post) => post.kind !== "system" && post.agent === "coordinator" && post.seq >= (swarm.round?.startSeq ?? 1));
  return !!last?.text.startsWith("[waiting-user]") && (last.createdAt ?? 0) >= (swarm.monitor?.resumedAt ?? 0);
}

function referencedSeqs(message: BoardMessage) {
  const body = message.text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|^>.*$/gm, "");
  return new Set(Array.from(body.matchAll(/#(\d+)/g), (match) => Number(match[1])));
}

export function classify(swarm: SwarmRecord, status: Status): Alert[] {
  if (status.round.status === "closed" || status.summary.observability !== "live") return [];
  const active = status.members.filter((member) => member.state !== "killed");
  const facts = swarm.messages.filter(
    (message) =>
      message.seq >= status.round.startSeq &&
      message.kind !== "system" &&
      !isMonitorResume(message.text) &&
      swarm.members[message.agent]?.role !== "monitor",
  );
  const latest = facts.at(-1);
  const coordinator = swarm.members.coordinator;
  if (
    coordinator.paused ||
    coordinator.pendingPermissions.length ||
    status.summary.waitingForUser ||
    active.find((m) => m.name === coordinator.name)?.failure
  )
    return [];
  const alerts: Alert[] = [];
  function report(cause: Cause, target: string, evidence: string, detail: string) {
    alerts.push({ cause, target, evidence, detail });
  }
  for (const member of active) {
    if (member.sessionID === coordinator.sessionID || swarm.members[member.name].paused) continue;
    for (const request of member.pendingPermissions) {
      report(
        "permission",
        "coordinator",
        request.id,
        `${member.name} (${member.sessionID}) needs approval for ${request.action} (request ${request.id}). Open its session to review.`,
      );
    }
    if (member.failure && member.failure.at >= (swarm.round?.startedAt ?? 0)) {
      report(
        member.failure.kind === "quota" ? "quota" : "error",
        "coordinator",
        member.failure.eventID,
        `${member.name}: ${member.failure.kind}: ${member.failure.message} (event ${member.failure.eventID}).`,
      );
    }
  }
  for (const item of swarm.deliveries ?? []) {
    if (
      item.state === "failed" &&
      facts.some((post) => post.seq === item.seq) &&
      active.some((m) => m.name === item.target && (m.lastPostSeq ?? 0) < item.seq)
    ) {
      report(
        "error",
        "coordinator",
        `#${item.seq}:${item.target}`,
        `Delivery #${item.seq} to ${item.target} failed: ${item.lastError}`,
      );
    }
  }
  if (
    alerts.length ||
    !status.summary.taskWorkers ||
    !latest ||
    status.summary.idleSinceMs < QUIET_MS ||
    active.some(
      (member) =>
        member.state === "working" ||
        member.backgroundCount ||
        member.pendingPermissions.length ||
        member.retry ||
        swarm.members[member.name].paused,
    )
  )
    return alerts;

  const refs = new Map(facts.map((post) => [post.seq, referencedSeqs(post)]));
  for (const post of facts) {
    if (post.kind !== "message" || !post.tags?.some((tag) => tag === "done" || tag === "checkpoint")) continue;
    const owner = swarm.members[post.agent]?.owner ?? "coordinator";
    if (
      !active.some((member) => messageMatchesMember(post, member.name)) &&
      !facts.some(
        (later) =>
          later.seq > post.seq &&
          later.agent !== post.agent &&
          (refs.get(later.seq)!.has(post.seq) || (later.agent === owner && !isUnread(swarm.members[owner], post))),
      )
    ) {
      report(
        "unaddressed_result",
        active.some((member) => member.name === owner) ? owner : "coordinator",
        `#${post.seq}`,
        `Result #${post.seq} from ${post.agent} has no recipient or follow-up.`,
      );
    }
  }
  const paths: { chain: number[]; target: string; ambiguous: boolean; cycle: boolean }[] = [];
  const endpoints = new Map<number, Set<string>>();
  const dependencies = new Set<number>();
  for (const member of active) {
    const action = member.pendingAction;
    if (!action || (!action.read && action.delivery !== "accepted")) continue;
    const end = facts.find((post) => post.seq === action.seq);
    if (!end) continue;
    const chain = [end.seq];
    const actors = new Set([member.name]);
    let link = end;
    let ambiguous = false;
    let cycle = false;
    while (!link.tags?.some((tag) => tag === "done" || tag === "checkpoint")) {
      if (actors.has(link.agent)) {
        cycle = true;
        break;
      }
      actors.add(link.agent);
      const cited = refs.get(link.seq)!;
      if ([...cited].some((seq) => seq >= link.seq || !swarm.messages.some((post) => post.seq === seq)))
        ambiguous = true;
      const parents = facts.filter(
        (post) => post.seq < link.seq && messageMatchesMember(post, link.agent) && cited.has(post.seq),
      );
      if (!parents.length) break;
      if (parents.length !== 1 || active.filter((m) => messageMatchesMember(link, m.name)).length !== 1)
        ambiguous = true;
      chain.unshift(...parents.map((post) => post.seq));
      if (ambiguous) break;
      link = parents[0];
    }
    paths.push({ chain, target: member.name, ambiguous, cycle });
    for (const seq of chain) {
      const targets = endpoints.get(seq) ?? new Set<string>();
      targets.add(member.name);
      endpoints.set(seq, targets);
      if (chain.length > 1) dependencies.add(seq);
    }
  }
  for (const { chain, target, ambiguous, cycle } of paths) {
    const endSeq = chain.at(-1)!;
    // Only a shared dependency is ambiguous; independent unanswered mentions remain separate.
    const fork = chain.find((seq) => dependencies.has(seq) && endpoints.get(seq)!.size > 1);
    if (fork !== undefined) {
      if (!alerts.some((alert) => alert.cause === "chain_wait" && alert.evidence === `#${fork}`))
        report(
          "chain_wait",
          "coordinator",
          `#${fork}`,
          `Dependency #${fork} has multiple possible next actors: ${[...endpoints.get(fork)!].join(", ")}.`,
        );
    } else if (chain.length > 1 || ambiguous) {
      report(
        "chain_wait",
        ambiguous || cycle ? "coordinator" : target,
        `#${endSeq}`,
        `Waiting chain ${chain.map((seq) => `#${seq}`).join(" → ")}; ${cycle ? "cycle" : ambiguous ? "ambiguous endpoint" : `next: ${target}`}.`,
      );
    } else {
      report("unanswered_mention", target, `#${endSeq}`, `No later board response from ${target} to #${endSeq}.`);
    }
  }
  if (
    !alerts.length &&
    !active.some((member) => member.pendingAction) &&
    latest.kind === "message" &&
    !latest.tags?.includes("stall")
  ) {
    report(
      "coordinator_stuck",
      "coordinator",
      `#${latest.seq}`,
      `Open round, idle members and no next actor after #${latest.seq}.`,
    );
  }
  return alerts.sort((a, b) => Number(b.cause === "chain_wait") - Number(a.cause === "chain_wait"));
}

export function nextAlert(swarm: SwarmRecord, candidates: Alert[], now: number) {
  for (const alert of candidates) {
    if (
      swarm.monitor?.mode !== "active" &&
      alert.cause !== "permission" &&
      alert.cause !== "quota" &&
      alert.cause !== "error"
    )
      continue;
    const roundID = swarm.round?.id ?? "r1";
    const key = JSON.stringify([roundID, alert.cause, alert.target, alert.evidence]);
    if (
      alert.cause === "permission" &&
      swarm.incidents?.some((item) => item.cause === "permission" && item.evidence === alert.evidence)
    )
      continue;
    const previous = swarm.incidents?.find((item) => item.key === key);
    if (previous && (previous.alertCount >= 2 || now - previous.lastAlertAt < ESCALATE_MS)) continue;
    const recipient = previous ? "coordinator" : alert.target;
    const incident: IncidentRecord = {
      ...alert,
      key,
      roundID,
      alertCount: (previous?.alertCount ?? 0) + 1,
      lastAlertAt: now,
    };
    return { recipient, incident };
  }
}
