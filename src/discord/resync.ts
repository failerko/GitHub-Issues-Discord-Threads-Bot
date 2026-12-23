import {
  BoardFields,
  getBoardFields,
  listIssues,
} from "../github/githubActions";
import { GitIssue } from "../interfaces";
import { Actions, logger } from "../logger";
import { store } from "../store";
import {
  archiveThread,
  editThreadTags,
  fallbackTagId,
  getThreadChannel,
  TAG_BUDGET,
} from "./discordActions";

export interface ResyncResult {
  checked: number;
  retagged: number;
  closed: number;
  failed: number;
  missing: number; // threads whose issue is no longer in the repository
}

/** The tags a thread should have according to GitHub. */
export function tagsFromGithub(
  currentTags: string[],
  issue: GitIssue,
  board: BoardFields | undefined,
): string[] {
  // Tags GitHub decides. Status and Priority only count when the issue is on
  // the board; otherwise there is nothing to compare them with.
  const managed = new Set([
    ...store.tagMap.values(),
    ...(board ? store.kanbanTagMap.values() : []),
    ...(board ? store.priorityTagMap.values() : []),
  ]);

  // Most important first, since only the first few fit on a thread.
  const wanted = [
    board?.status && store.kanbanTagMap.get(board.status),
    issue.type && store.tagMap.get(issue.type.name),
    board?.priority && store.priorityTagMap.get(board.priority),
    ...issue.labels.map((label) => store.tagMap.get(label.name)),
    ...currentTags.filter((tag) => !managed.has(tag)),
  ].filter((tag): tag is string => Boolean(tag));

  // Forums can require a tag, so never leave a thread without one.
  if (wanted.length === 0) {
    const fallback = fallbackTagId();
    return fallback ? [fallback] : currentTags;
  }
  return [...new Set(wanted)].slice(0, TAG_BUDGET.perThread);
}

/**
 * Bring every linked thread in line with GitHub: tags, and closed issues whose
 * thread is still open. Never writes to GitHub. A closed thread on an open issue
 * is left alone, because Discord closes idle threads by itself.
 */
export async function resyncThreads(): Promise<ResyncResult> {
  const result = { checked: 0, retagged: 0, closed: 0, failed: 0, missing: 0 };

  // Issues that change while this runs are handled by their webhook, and the
  // snapshot below is out of date for them.
  const touched = new Set<string>();
  store.touchedDuringResync = touched;

  try {
    const [issues, board] = await Promise.all([listIssues(), getBoardFields()]);
    const issuesByNodeId = new Map(issues.map((i) => [i.node_id, i]));

    for (const { node_id } of [...store.threads]) {
      if (!node_id || touched.has(node_id)) continue;

      const issue = issuesByNodeId.get(node_id);
      if (!issue) {
        result.missing++;
        continue;
      }

      const { thread, channel } = await getThreadChannel(node_id);
      if (!thread || !channel) {
        result.failed++;
        continue;
      }

      result.checked++;
      thread.closed = issue.state === "closed";
      const wasOpen = !channel.archived;

      const tags = await editThreadTags(
        thread,
        channel,
        Actions.Tagged,
        (current) => tagsFromGithub(current, issue, board.get(node_id)),
      );
      if (tags === "changed") result.retagged++;

      if (thread.closed) await archiveThread(node_id);
      if (thread.closed && wasOpen && channel.archived) result.closed++;

      if (tags === "failed" || (thread.closed && !channel.archived)) {
        result.failed++;
      }
    }
  } finally {
    store.touchedDuringResync = undefined;
  }

  logger.info(`Resync: ${JSON.stringify(result)}`);
  return result;
}
