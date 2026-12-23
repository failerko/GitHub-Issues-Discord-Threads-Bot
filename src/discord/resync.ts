import {
  BoardFields,
  getBoardFields,
  getIssue,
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

const HOUR_MS = 60 * 60 * 1000;
const AUTO_RESYNC_INTERVAL_MS = 24 * HOUR_MS;
// Each run also covers the last hour before the previous one, in case the clocks
// here and at GitHub differ or GitHub was slow to record a change.
const OVERLAP_MS = HOUR_MS;

// Everything GitHub changed before this is known to be on Discord. Not saved, so
// the first run after a restart is a full one.
let syncedUntil: Date | undefined;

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
 *
 * With `onlyChanged`, looks only at issues that changed on GitHub since the last
 * successful run.
 */
export async function resyncThreads({
  onlyChanged = false,
} = {}): Promise<ResyncResult> {
  const startedAt = Date.now();
  const since = onlyChanged ? syncedUntil : undefined;
  const result = { checked: 0, retagged: 0, closed: 0, failed: 0, missing: 0 };

  // Issues that change while this runs are handled by their webhook, and the
  // snapshot below is out of date for them.
  const touched = new Set<string>();
  store.touchedDuringResync = touched;

  try {
    const [issues, board] = await Promise.all([
      listIssues(since),
      getBoardFields(),
    ]);
    const issuesByNodeId = new Map(issues.map((i) => [i.node_id, i]));

    for (const { node_id, number } of [...store.threads]) {
      if (!node_id || touched.has(node_id)) continue;

      const card = board.get(node_id);
      let issue = issuesByNodeId.get(node_id);
      if (!issue && since) {
        // Moving a card does not count as an update to its issue, so an issue
        // missing from the list may still have changed on the board.
        if (!number || !card || card.updatedAt < since) continue;
        issue = ((await getIssue(number)) as GitIssue | null) ?? undefined;
        if (!issue) {
          result.failed++;
          continue;
        }
      }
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
        (current) => tagsFromGithub(current, issue, card),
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

  // After a failure the next run covers this period again.
  if (result.failed === 0) syncedUntil = new Date(startedAt - OVERLAP_MS);

  logger.info(
    `Resync (${since ? `changes since ${since.toISOString()}` : "all issues"}): ${JSON.stringify(result)}`,
  );
  return result;
}

/**
 * Resync now and then every 24 hours. The run at startup is a full one and makes
 * up for whatever happened while the bot was offline.
 */
export function startAutoResync() {
  const run = async () => {
    if (store.touchedDuringResync) {
      logger.info("Resync: skipped, one is already running");
      return;
    }
    try {
      await resyncThreads({ onlyChanged: true });
    } catch (err) {
      logger.error(
        `Automatic resync failed: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    }
  };
  void run();
  setInterval(run, AUTO_RESYNC_INTERVAL_MS);
}
