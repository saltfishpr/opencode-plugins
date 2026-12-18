export function makeSessionKey(serverId: string, sessionId: string): string {
  return `${serverId}\n${sessionId}`;
}

export function makeTaskKey(sessionKey: string, taskId: string): string {
  return `${sessionKey}\n${taskId}`;
}

export function makeThoughtExpandKey(taskScope: string, seq: number): string {
  return `${taskScope}\nthought\n${seq}`;
}

export function makeCompactionExpandKey(taskScope: string, seq: number): string {
  return `${taskScope}\ncompaction\n${seq}`;
}

export function makeToolExpandKey(taskScope: string, seq: number): string {
  return `${taskScope}\ntool\n${seq}`;
}

export function makeDiffExpandPrefix(taskScope: string, seq: number): string {
  return `${taskScope}\ndiff\n${seq}\n`;
}

export function makeDiffExpandKey(taskScope: string, seq: number, blockIndex: number): string {
  return `${taskScope}\ndiff\n${seq}\n${blockIndex}`;
}

export function extractSessionKey(scopedKey: string): string | null {
  const firstNl = scopedKey.indexOf("\n");
  if (firstNl < 0) return null;
  const secondNl = scopedKey.indexOf("\n", firstNl + 1);
  return secondNl < 0 ? scopedKey : scopedKey.slice(0, secondNl);
}
