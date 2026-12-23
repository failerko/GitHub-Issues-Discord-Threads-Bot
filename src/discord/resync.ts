import { SnowflakeUtil } from "discord.js";
import {
  BoardFields,
  fillCommentsData,
  getBoardFields,
  getIssue,
  getLinkedThreadId,
  listIssues,
  toThread,
} from "../github/githubActions";
import { GitIssue } from "../interfaces";
import { Actions, logger } from "../logger";
import { store } from "../store";
import {
  archiveThread,
  createThreadForIssue,
  editThreadTags,
  fallbackTagId,
  fetchForumThreads,
  getThreadChannel,
  loadDiscordState,
  TAG_BUDGET,
} from "./discordActions";
import client from "./discord";

const HOUR_MS = 60 * 60 * 1000;
const AUTO_RESYNC_INTERVAL_MS = 24 * HOUR_MS;
// Each run also covers the last hour before the previous one, in case the clocks
// here and at GitHub differ or GitHub was slow to record a change.
const OVERLAP_MS = HOUR_MS;

// Everything GitHub changed before this is known to be on Discord. Not saved, so
// the first run after a restart is a full one.
let syncedUntil: Date | undefined;

// When the bot started linking issues. Older issues never had a thread, so only
// newer ones without a thread are known to have been missed.
let botSince: number | undefined;

export interface ResyncResult {
  checked: number;
  retagged: number;
  closed: number;
  failed: number;
  missing: number; // threads whose issue is no longer in the repository
  relinked: number[]; // issues whose thread the bot had lost track of
  created: number[]; // issues that got a new thread
  // Issues without a thread that were left that way
  backlog: number[]; // open, from before the bot was added
  threadDeleted: number[]; // open, but their thread was deleted in Discord
  closedWithoutThread: number;
  forumError?: string; // set when the forum could not be read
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

/** The issue number the bot appends to thread titles, e.g. "Crash [#42]". */
function issueNumberInTitle(title: string): number | undefined {
  const match = title.match(/\[#(\d+)\]$/);
  return match ? Number(match[1]) : undefined;
}

/**
 * Link issues the bot knows no thread for. The link in an issue is lost when
 * somebody replaces its text, so fall back to the number in the thread's title.
 * Creates threads for open issues that never had one.
 */
async function linkUntrackedIssues(
  issues: GitIssue[],
  board: Map<string, BoardFields>,
  touched: Set<string>,
  includeBacklog: boolean,
  result: ResyncResult,
) {
  const isTracked = (issue: GitIssue) =>
    store.threads.some((t) => t.node_id === issue.node_id);
  const untracked = issues.filter((issue) => !isTracked(issue));
  if (untracked.length === 0) return;

  const forumThreads = await fetchForumThreads();

  // Only titles written by the bot count; anyone can put "[#42]" in their own.
  const byTitle = new Map<number, string>();
  for (const [id, channel] of forumThreads) {
    const number = issueNumberInTitle(channel.name);
    if (!number || channel.ownerId !== client.user?.id) continue;
    const other = byTitle.get(number);
    if (!other || BigInt(id) > BigInt(other)) byTitle.set(number, id);
  }

  const withoutThread: GitIssue[] = [];
  const relinked = [];
  for (const issue of untracked) {
    const linkedId = getLinkedThreadId(issue.body);
    const id =
      linkedId && forumThreads.has(linkedId)
        ? linkedId
        : byTitle.get(issue.number);
    const channel = id && forumThreads.get(id);
    if (!channel || store.threads.some((t) => t.id === id && t.number)) {
      withoutThread.push(issue);
      continue;
    }
    const thread = toThread(issue, channel.id);
    loadDiscordState(thread, channel);
    store.deleteThread(channel.id);
    store.threads.push(thread);
    relinked.push(thread);
    result.relinked.push(issue.number);
  }
  if (relinked.length > 0) await fillCommentsData(relinked);

  // The later of the two dates, so that linking an old issue or an old thread by
  // hand does not make the bot look older than it is.
  const threadIds = new Map(store.threads.map((t) => [t.node_id, t.id]));
  for (const issue of issues) {
    const id = threadIds.get(issue.node_id);
    if (!id) continue;
    const linkedAt = Math.max(
      Date.parse(issue.created_at),
      SnowflakeUtil.timestampFrom(id),
    );
    if (botSince === undefined || linkedAt < botSince) botSince = linkedAt;
  }

  for (const issue of withoutThread) {
    if (issue.state === "closed") {
      result.closedWithoutThread++;
      continue;
    }
    // Its text still links to a thread, so somebody deleted that on purpose.
    if (getLinkedThreadId(issue.body)) {
      result.threadDeleted.push(issue.number);
      continue;
    }
    const isBacklog =
      botSince === undefined || Date.parse(issue.created_at) < botSince;
    if (isBacklog && !includeBacklog) {
      result.backlog.push(issue.number);
      continue;
    }
    // A webhook may have created it since the issues were listed.
    if (touched.has(issue.node_id) || isTracked(issue)) continue;

    const tags = tagsFromGithub([], issue, board.get(issue.node_id));
    const replayed = await createThreadForIssue(issue, tags);
    if (replayed === undefined) result.failed++;
    else result.created.push(issue.number);
  }
}

/**
 * Bring the forum in line with GitHub: find or create missing threads, fix tags,
 * and close threads whose issue is closed. A closed thread on an open issue is
 * left alone, because Discord closes idle threads by itself. The only thing
 * written to GitHub is the link to a newly created thread.
 *
 * With `onlyChanged`, looks only at issues that changed on GitHub since the last
 * successful run. `includeBacklog` also creates threads for open issues from
 * before the bot was added.
 */
export async function resyncThreads({
  onlyChanged = false,
  includeBacklog = false,
} = {}): Promise<ResyncResult> {
  const startedAt = Date.now();
  const since = onlyChanged ? syncedUntil : undefined;
  const result: ResyncResult = {
    checked: 0,
    retagged: 0,
    closed: 0,
    failed: 0,
    missing: 0,
    relinked: [],
    created: [],
    backlog: [],
    threadDeleted: [],
    closedWithoutThread: 0,
  };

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

    try {
      await linkUntrackedIssues(issues, board, touched, includeBacklog, result);
    } catch (err) {
      // Known threads can still be synced without the list of the forum's threads.
      result.forumError = err instanceof Error ? err.message : "Unknown error";
      result.failed++;
      logger.error(`Resync: could not look for threads: ${result.forumError}`);
    }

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

const list = (numbers: number[]) =>
  numbers
    .slice(0, 40)
    .map((n) => `#${n}`)
    .join(", ") + (numbers.length > 40 ? ", ..." : "");

/** Summary of a resync for the person who ran it. */
export function describeResync(result: ResyncResult): string {
  const { relinked, created, backlog, threadDeleted } = result;
  const lines = [
    `Checked ${result.checked} thread(s): updated tags on ${result.retagged}, closed ${result.closed}.`,
    relinked.length &&
      `Found ${relinked.length} thread(s) that had lost their link to an issue: ${list(relinked)}`,
    created.length &&
      `Created ${created.length} missing thread(s): ${list(created)}`,
    backlog.length &&
      `${backlog.length} open issue(s) from before the bot was added have no thread: ${list(backlog)}. Run \`/resync backlog:True\` to create them.`,
    threadDeleted.length &&
      `${threadDeleted.length} open issue(s) had their thread deleted: ${list(threadDeleted)}. Use \`/sync-issue\` to create a new one.`,
    result.closedWithoutThread &&
      `${result.closedWithoutThread} closed issue(s) have no thread.`,
    result.missing &&
      `${result.missing} thread(s) have no matching issue in the repository and were left alone.`,
    result.forumError &&
      `Could not read the forum's threads, so missing ones were not looked for: ${result.forumError}`,
    result.failed && `${result.failed} problem(s), see the bot's log.`,
  ];
  return lines.filter(Boolean).join("\n");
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
