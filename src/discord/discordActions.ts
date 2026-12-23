import {
  EmbedBuilder,
  ForumChannel,
  MessagePayload,
  ThreadChannel,
} from "discord.js";
import { config } from "../config";
import { GitIssue, ProjectColumn, Thread } from "../interfaces";
import {
  getIssueComments,
  octokit,
  repoCredentials,
} from "../github/githubActions";
import {
  ActionValue,
  Actions,
  Triggerer,
  getDiscordUrl,
  logger,
} from "../logger";
import { store } from "../store";
import client from "./discord";

// Discord allows 20 tags per forum and 5 per thread. Every source below
// competes for both, so each gets a hard allocation and overflow is skipped
// with a warning rather than pushing setAvailableTags past the limit and
// failing the entire sync.
export const TAG_BUDGET = {
  total: 20, // Discord hard limit per forum
  perThread: 5, // Discord hard limit per thread
  types: 3, // Bug / Feature / Task, from GitHub native issue types
  status: 8, // Project Status column tags
  priority: 4, // Project Priority column tags
  labels: 5, // GitHub repo label tags
};

// Labels matching this are milestone markers (M2, M3, ...). They multiply
// without bound, so they are never mirrored as Discord tags.
const MILESTONE_LABEL_PATTERN = /^M\d+$/;

export function isMilestoneLabel(name: string): boolean {
  return MILESTONE_LABEL_PATTERN.test(name);
}

// The board's intake column. GitHub's project workflow already defaults new
// issues here, so it doubles as the "untriaged" marker that the old
// "Needs Triage" label used to provide.
const INTAKE_COLUMN = "unsorted";

/**
 * Tag applied when nothing else resolved, so a thread is never created with an
 * empty tag list (forums can be configured to require one).
 */
export function fallbackTagId(): string | undefined {
  for (const [name, id] of store.kanbanTagMap.entries()) {
    if (name.toLowerCase() === INTAKE_COLUMN) return id;
  }
  return undefined;
}

interface OpinionatedTag {
  name: string;
  moderated?: boolean;
  emoji?: { id: null; name: string };
  color?: string; // 6-char hex for GitHub label, no # prefix
  isType?: boolean; // true = synced via GitHub native issue types, not labels
}

// Only issue-type tags are defined here. Everything else that used to live in
// this list is now mirrored from its source of truth on GitHub: repo labels via
// syncLabelTags, and Status/Priority via the project board. The bot no longer
// creates labels on GitHub, so deleting a label there removes its tag here.
const OPINIONATED_TAGS: OpinionatedTag[] = [
  {
    name: "Bug",
    emoji: { id: null, name: "\u{1F534}" },
    color: "d73a4a",
    isType: true,
  },
  {
    name: "Feature",
    emoji: { id: null, name: "\u{1F7E2}" },
    color: "a2eeef",
    isType: true,
  },
  {
    name: "Task",
    emoji: { id: null, name: "\u{1F535}" },
    color: "0075ca",
    isType: true,
  },
];

/** Set of tag names that map to GitHub native issue types (not labels) */
export const TYPE_TAG_NAMES = new Set(
  OPINIONATED_TAGS.filter((t) => t.isType).map((t) => t.name),
);

const COLUMN_COLOR_TO_EMOJI: Record<string, string> = {
  GRAY: "\u{26AB}", // Black circle (closest to gray)
  RED: "\u{1F534}", // Red circle
  ORANGE: "\u{1F7E0}", // Orange circle
  YELLOW: "\u{1F7E1}", // Yellow circle
  GREEN: "\u{1F7E2}", // Green circle
  BLUE: "\u{1F535}", // Blue circle
  PURPLE: "\u{1F7E3}", // Purple circle
  PINK: "\u{1F534}", // Red circle (no pink circle exists)
};

const info = (action: ActionValue, thread: Thread) =>
  logger.info(`${Triggerer.Github} | ${action} | ${getDiscordUrl(thread)}`);

/**
 * IMG-02: Extract image URLs from GitHub markdown content.
 * Handles both markdown image syntax ![alt](url) and HTML <img src="url"> tags.
 * Returns deduplicated array of image URL strings.
 */
export function extractImageUrls(markdown: string): string[] {
  if (!markdown) return [];

  const urls: string[] = [];

  // Markdown images: ![alt](url) or ![alt](url "title")
  const mdRegex = /!\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g;
  let match;
  while ((match = mdRegex.exec(markdown)) !== null) {
    urls.push(match[2]);
  }

  // HTML img tags: <img ... src="url" ...>
  const htmlRegex = /<img\s[^>]*src=["']([^"']+)["'][^>]*>/gi;
  while ((match = htmlRegex.exec(markdown)) !== null) {
    urls.push(match[1]);
  }

  // Deduplicate
  return [...new Set(urls)];
}

/**
 * IMG-02: Strip image syntax (markdown and HTML) from text so Discord
 * doesn't show raw tags alongside the embeds.
 */
export function stripImageSyntax(markdown: string): string {
  if (!markdown) return markdown;
  return markdown
    .replace(/!\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)/g, "")
    .replace(/<img\s[^>]*src=["'][^"']+["'][^>]*\/?>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * IMG-02: Create Discord embed objects for image URLs.
 * Discord supports up to 10 embeds per message; slices to 10 if more.
 */
export function createImageEmbeds(imageUrls: string[]): EmbedBuilder[] {
  return imageUrls.slice(0, 10).map((url) => new EmbedBuilder().setImage(url));
}

/**
 * ThreadUpdate is compared against these fields, so they must start from what
 * Discord shows. Starting from GitHub's state makes the first event after a
 * restart look like a user edit, which is then written back to GitHub.
 */
export function loadDiscordState(thread: Thread, channel: ThreadChannel) {
  thread.appliedTags = [...channel.appliedTags];
  thread.archived = channel.archived;
  thread.locked = channel.locked;
}

/** Every post in the forum, open and closed, by thread id. */
export async function fetchForumThreads(): Promise<Map<string, ThreadChannel>> {
  const forum = (await client.channels.fetch(
    config.DISCORD_CHANNEL_ID,
  )) as ForumChannel;

  const { threads } = await forum.threads.fetchActive();
  const found = new Map<string, ThreadChannel>(threads);

  let before: Date | undefined;
  for (;;) {
    const page = await forum.threads.fetchArchived({ limit: 100, before });
    page.threads.forEach((thread, id) => found.set(id, thread));
    // Pages are ordered by when threads were archived, newest first.
    const oldest = page.threads.last()?.archivedAt;
    if (!page.hasMore || !oldest) return found;
    before = oldest;
  }
}

/**
 * Create the thread for an existing issue and replay its comments. Returns the
 * number of comments replayed, or undefined if the thread could not be created.
 */
export async function createThreadForIssue(
  issue: Pick<GitIssue, "title" | "number" | "node_id" | "user"> & {
    body?: string | null;
  },
  appliedTags: string[],
  onReplay?: (count: number) => Promise<unknown>,
): Promise<number | undefined> {
  await createThread({
    body: issue.body || "",
    login: issue.user?.login || "unknown",
    title: issue.title,
    appliedTags,
    node_id: issue.node_id,
    number: issue.number,
  });
  if (!store.threads.some((t) => t.node_id === issue.node_id)) return undefined;

  // Comments that came from Discord carry a link back to it.
  const comments = (await getIssueComments(issue.number)).filter(
    (c) => !c.body?.includes("discord.com/channels/"),
  );
  if (comments.length > 0) await onReplay?.(comments.length);

  for (const comment of comments) {
    await createComment({
      git_id: comment.id,
      body: comment.body || "",
      login: comment.user?.login || "unknown",
      avatar_url:
        comment.user?.avatar_url ||
        "https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png",
      node_id: issue.node_id,
    });
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return comments.length;
}

// Issues whose thread is being created, so that a webhook and a resync handling
// the same issue at once do not create two.
const creatingThreads = new Set<string>();

export async function createThread({
  body,
  login,
  title,
  appliedTags,
  node_id,
  number,
}: {
  body: string;
  login: string;
  title: string;
  appliedTags: string[];
  node_id: string;
  number: number;
}) {
  if (creatingThreads.has(node_id)) return;
  creatingThreads.add(node_id);

  try {
    const forum = client.channels.cache.get(
      config.DISCORD_CHANNEL_ID,
    ) as ForumChannel;

    // LINK-02: Append [#N] suffix to thread title
    const suffix = ` [#${number}]`;
    const maxBase = 100 - suffix.length;
    const suffixedTitle =
      title.length + suffix.length > 100
        ? title.slice(0, maxBase) + suffix
        : title + suffix;

    // LINK-01: Include GitHub issue URL in first message
    const issueUrl = `https://github.com/${config.GITHUB_OWNER}/${config.GITHUB_REPOSITORY}/issues/${number}`;

    // IMG-02: Extract image URLs from body, create embeds, and strip image tags from text
    const imageUrls = body ? extractImageUrls(body) : [];
    const imageEmbeds = createImageEmbeds(imageUrls);
    const displayBody = imageUrls.length > 0 ? stripImageSyntax(body) : body;

    // Build the message content and truncate to Discord's 2000 char limit
    const DISCORD_MAX_CONTENT = 2000;
    const prefix = `**${login}** opened this issue on GitHub: ${issueUrl}\n\n`;
    const truncationNote = `\n\n... [truncated - see full issue on GitHub](${issueUrl})`;
    const bodyText = displayBody || "*No description provided.*";

    let messageContent: string;
    if ((prefix + bodyText).length > DISCORD_MAX_CONTENT) {
      const maxBodyLength =
        DISCORD_MAX_CONTENT - prefix.length - truncationNote.length;
      messageContent =
        prefix + bodyText.slice(0, maxBodyLength) + truncationNote;
    } else {
      messageContent = prefix + bodyText;
    }

    const forumThread = await forum.threads.create({
      message: {
        content: messageContent,
        ...(imageEmbeds.length > 0 && { embeds: imageEmbeds }),
      },
      name: suffixedTitle,
      appliedTags,
    });

    // Directly register in store -- don't rely on handleThreadCreate
    const existingIndex = store.threads.findIndex(
      (t) => t.id === forumThread.id,
    );
    if (existingIndex !== -1) {
      // handleThreadCreate already added it -- patch it
      store.threads[existingIndex].node_id = node_id;
      store.threads[existingIndex].number = number;
      store.threads[existingIndex].body = body;
      store.threads[existingIndex].title = suffixedTitle;
    } else {
      // handleThreadCreate hasn't fired yet -- add it directly
      store.threads.push({
        id: forumThread.id,
        title: suffixedTitle,
        appliedTags: [...forumThread.appliedTags],
        node_id,
        number,
        body,
        comments: [],
        archived: false,
        locked: false,
      });
    }

    // Write Discord URL back to GitHub issue body for restart recovery
    const discordUrl = `https://discord.com/channels/${forum.guildId}/${forumThread.id}/${forumThread.id}`;
    const updatedBody = `${body || ""}\n\n---\n[View on Discord](${discordUrl})`;
    await octokit.rest.issues.update({
      ...repoCredentials,
      issue_number: number,
      body: updatedBody,
    });

    const thread = store.threads.find((t) => t.id === forumThread.id);
    if (thread) info(Actions.Created, thread);
  } catch (err) {
    logger.error(
      `Failed to create thread for issue #${number}: ${err instanceof Error ? err.message : "Unknown error"}`,
    );
  } finally {
    creatingThreads.delete(node_id);
  }
}

export async function createComment({
  git_id,
  body,
  login,
  avatar_url,
  node_id,
}: {
  git_id: number;
  body: string;
  login: string;
  avatar_url: string;
  node_id: string;
}) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  // IMG-02: Extract image URLs from body, create embeds, and strip image tags from text
  const imageUrls = body ? extractImageUrls(body) : [];
  const imageEmbeds = createImageEmbeds(imageUrls);
  let displayBody = imageUrls.length > 0 ? stripImageSyntax(body) : body;

  // Truncate comment body to Discord's 2000 char webhook message limit
  const DISCORD_WEBHOOK_MAX_CONTENT = 2000;
  if (displayBody && displayBody.length > DISCORD_WEBHOOK_MAX_CONTENT) {
    const commentTruncNote = "\n\n... [truncated]";
    displayBody =
      displayBody.slice(
        0,
        DISCORD_WEBHOOK_MAX_CONTENT - commentTruncNote.length,
      ) + commentTruncNote;
  }

  channel.parent
    ?.createWebhook({ name: login, avatar: avatar_url })
    .then((webhook) => {
      const messagePayload = MessagePayload.create(webhook, {
        content: displayBody,
        threadId: thread.id,
        ...(imageEmbeds.length > 0 && { embeds: imageEmbeds }),
      }).resolveBody();
      webhook
        .send(messagePayload)
        .then(({ id }) => {
          thread?.comments.push({ id, git_id });
          webhook.delete("Cleanup");

          info(Actions.Commented, thread);
          return rearchiveIfClosed(thread, channel);
        })
        .catch(console.error);
    })
    .catch(console.error);
}

export async function sendActivityMessage({
  node_id,
  login,
  avatar_url,
  title,
  description,
  color,
}: {
  node_id: string;
  login: string;
  avatar_url: string;
  title: string;
  description: string;
  color: number;
}) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  try {
    const webhook = await channel.parent?.createWebhook({
      name: login,
      avatar: avatar_url,
    });
    if (!webhook) return;

    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(description)
      .setColor(color)
      .setTimestamp();

    const messagePayload = MessagePayload.create(webhook, {
      embeds: [embed],
      threadId: thread.id,
    }).resolveBody();
    await webhook.send(messagePayload);
    await webhook.delete("Cleanup");

    info(Actions.Referenced, thread);
    await rearchiveIfClosed(thread, channel);
  } catch (err) {
    logger.warn(
      `Failed to send activity message to thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
    );
  }
}

export async function sendActivityMessageByNumber({
  number,
  login,
  avatar_url,
  title,
  description,
  color,
}: {
  number: number;
  login: string;
  avatar_url: string;
  title: string;
  description: string;
  color: number;
}) {
  const thread = store.threads.find((t) => t.number === number);
  if (!thread?.node_id) {
    logger.warn(`Activity: No thread found for issue #${number}`);
    return;
  }

  await sendActivityMessage({
    node_id: thread.node_id,
    login,
    avatar_url,
    title,
    description,
    color,
  });
}

/**
 * Run edits to one thread one at a time. GitHub sends related events together
 * (closed + moved to Done), and Discord rejects an edit to a thread that another
 * handler has just archived.
 */
const threadQueues = new Map<string, Promise<unknown>>();
export function queueThreadEdit<T>(
  threadId: string,
  edit: () => Promise<T>,
): Promise<T> {
  const run = (threadQueues.get(threadId) ?? Promise.resolve()).then(edit);
  const settled = run
    .catch(() => undefined)
    .then(() => {
      if (threadQueues.get(threadId) === settled) threadQueues.delete(threadId);
    });
  threadQueues.set(threadId, settled);
  return run;
}

/** Posting in a thread unarchives it, so put a closed issue's thread back. */
async function rearchiveIfClosed(
  thread: Thread,
  channel: ThreadChannel<boolean>,
) {
  if (!thread.closed) return;
  await queueThreadEdit(thread.id, async () => {
    try {
      // Not checking channel.archived: the cache may not show the unarchive yet.
      await channel.setArchived(true);
    } catch (err) {
      logger.warn(
        `Failed to re-archive thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    }
  });
}

export async function archiveThread(node_id: string | undefined) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  await queueThreadEdit(thread.id, async () => {
    if (channel.archived) return;
    try {
      await channel.setArchived(true);
      thread.archived = true;
      info(Actions.Closed, thread);
    } catch (err) {
      logger.warn(
        `Failed to archive thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    }
  });
}

export async function unarchiveThread(node_id: string | undefined) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  await queueThreadEdit(thread.id, async () => {
    if (!channel.archived) return;
    try {
      await channel.setArchived(false);
      thread.archived = false;
      info(Actions.Reopened, thread);
    } catch (err) {
      logger.warn(
        `Failed to unarchive thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    }
  });
}

export async function lockThread(node_id: string | undefined) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  await queueThreadEdit(thread.id, async () => {
    if (channel.locked) return;
    try {
      thread.locked = true;
      if (channel.archived) {
        thread.lockLocking = true;
        await channel.setArchived(false);
        await channel.setLocked(true);
        await channel.setArchived(true);
      } else {
        await channel.setLocked(true);
      }
      info(Actions.Locked, thread);
    } catch (err) {
      thread.locked = false; // Revert on failure
      logger.warn(
        `Failed to lock thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    }
  });
}

export async function unlockThread(node_id: string | undefined) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  await queueThreadEdit(thread.id, async () => {
    if (!channel.locked) return;
    try {
      thread.locked = false;
      if (channel.archived) {
        thread.lockLocking = true;
        await channel.setArchived(false);
        await channel.setLocked(false);
        await channel.setArchived(true);
      } else {
        await channel.setLocked(false);
      }
      info(Actions.Unlocked, thread);
    } catch (err) {
      thread.locked = true; // Revert on failure
      logger.warn(
        `Failed to unlock thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
    }
  });
}

export async function deleteThread(node_id: string | undefined) {
  const { channel, thread } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  try {
    await channel.delete();
    store.deleteThread(thread?.id);
    info(Actions.Deleted, thread);
  } catch (err) {
    logger.warn(
      `Failed to delete thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
    );
  }
}

export async function getThreadChannel(node_id: string | undefined): Promise<{
  channel: ThreadChannel<boolean> | undefined;
  thread: Thread | undefined;
}> {
  let channel: ThreadChannel<boolean> | undefined;
  if (!node_id) return { thread: undefined, channel };

  const thread = store.threads.find((thread) => thread.node_id === node_id);
  if (!thread) return { thread, channel };

  channel = <ThreadChannel | undefined>client.channels.cache.get(thread.id);
  if (channel) return { thread, channel };

  try {
    const fetchChanel = await client.channels.fetch(thread.id);
    channel = <ThreadChannel | undefined>fetchChanel;
  } catch (err) {
    /* empty */
  }

  return { thread, channel };
}

/** Compare tag lists ignoring order, which carries no meaning. */
export function sameTags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tag) => b.includes(tag));
}

// Tag lists each thread had before and after the bot's recent edits, newest last.
// ThreadUpdate can arrive after later edits have already been made, so the
// latest list alone is not enough to recognise the bot's own events.
const recentBotTags = new Map<string, { tags: string[]; until: number }[]>();
const BOT_TAGS_TTL_MS = 5000;

/** Whether a thread's tags come from the bot's newest edit, an older one, or neither. */
export function matchBotEdit(
  threadId: string,
  tags: string[],
): "latest" | "older" | undefined {
  const recent = (recentBotTags.get(threadId) ?? []).filter(
    (entry) => entry.until > Date.now(),
  );
  if (recent.length > 0) recentBotTags.set(threadId, recent);
  else recentBotTags.delete(threadId);

  const newest = recent[recent.length - 1];
  if (newest && sameTags(newest.tags, tags)) return "latest";
  return recent.some((entry) => sameTags(entry.tags, tags))
    ? "older"
    : undefined;
}

/**
 * Apply a tag change to a thread, briefly unarchiving it if needed. `change`
 * receives the current tags and returns the new ones.
 */
export async function editThreadTags(
  thread: Thread,
  channel: ThreadChannel<boolean>,
  action: ActionValue,
  change: (tags: string[]) => string[],
): Promise<"changed" | "unchanged" | "failed"> {
  return queueThreadEdit(thread.id, async () => {
    // Uses the store, not channel.appliedTags: a late event can briefly set the
    // cached channel back to an older state.
    const oldTags = thread.appliedTags;
    const newTags = change([...oldTags]);
    if (sameTags(newTags, oldTags)) return "unchanged";

    const entries = [oldTags, newTags].map((tags) => ({
      tags,
      until: Infinity,
    }));
    recentBotTags.set(thread.id, [
      ...(recentBotTags.get(thread.id) ?? []),
      ...entries,
    ]);
    thread.appliedTags = newTags;

    try {
      const wasArchived = channel.archived;
      // Discord rejects edits to archived threads unless they also unarchive.
      await channel.edit({ appliedTags: newTags, archived: false });
      if (wasArchived || thread.closed) await channel.setArchived(true);
      info(action, thread);
      return "changed";
    } catch (err) {
      thread.appliedTags = [...channel.appliedTags];
      logger.warn(
        `Failed to update tags of thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
      );
      return "failed";
    } finally {
      for (const entry of entries) entry.until = Date.now() + BOT_TAGS_TTL_MS;
    }
  });
}

/**
 * Give a thread one tag out of a group that allows only one (Status, Priority or
 * issue type). Replaces every tag of the group, not just the previous value
 * GitHub reports: the thread may have missed an earlier change.
 */
export async function replaceGroupTag(
  node_id: string,
  newTagId: string,
  groupTagIds: Set<string>,
  group: string,
) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  await editThreadTags(thread, channel, Actions.Tagged, (tags) => {
    const otherTags = tags.filter((t) => !groupTagIds.has(t));
    if (otherTags.length >= TAG_BUDGET.perThread) {
      logger.warn(
        `Thread ${thread.title}: Cannot add ${group} tag, at ${TAG_BUDGET.perThread}-tag limit`,
      );
      return tags;
    }
    return [...otherTags, newTagId];
  });
}

export async function addTagToThread(node_id: string, tagId: string) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  await editThreadTags(thread, channel, Actions.Tagged, (tags) => {
    if (tags.includes(tagId)) return tags;
    if (tags.length >= TAG_BUDGET.perThread) {
      logger.warn(
        `Thread ${thread.title}: Cannot add tag, already at ${TAG_BUDGET.perThread}-tag limit`,
      );
      return tags;
    }
    return [...tags, tagId];
  });
}

export async function removeTagFromThread(node_id: string, tagId: string) {
  const { thread, channel } = await getThreadChannel(node_id);
  if (!thread || !channel) return;

  await editThreadTags(thread, channel, Actions.Untagged, (tags) => {
    if (tags.length === 1 && tags[0] === tagId) {
      logger.warn(
        `Thread ${thread.title}: Cannot remove last tag, forum requires at least one`,
      );
      return tags;
    }
    return tags.filter((t) => t !== tagId);
  });
}

/**
 * Discord rejects setAvailableTags with "Tag names must be unique" and compares
 * names case-insensitively, while every lookup here matches exactly. A forum tag
 * that differs from a project column only in case ("In Progress" vs
 * "In progress"), or two column names that collide once truncated to Discord's
 * 20-character limit, would otherwise be appended as a duplicate and fail the
 * whole batch. Keeps the first occurrence, which is always the existing tag, so
 * tag IDs and the threads referencing them survive.
 */
function dedupeTagsByName<T extends { name: string }>(tags: T[]): T[] {
  const kept = new Map<string, T>();
  const dropped: string[] = [];

  for (const tag of tags) {
    const key = tag.name.toLowerCase();
    if (kept.has(key)) {
      dropped.push(`"${tag.name}" (collides with "${kept.get(key)!.name}")`);
      continue;
    }
    kept.set(key, tag);
  }

  if (dropped.length > 0) {
    logger.warn(`Tags: Skipped duplicate tag name(s): ${dropped.join(", ")}`);
  }
  return [...kept.values()];
}

/** Case-insensitive tag lookup, matching how Discord enforces name uniqueness. */
function findTagByName<T extends { name: string }>(
  tags: T[],
  name: string,
): T | undefined {
  return tags.find((t) => t.name.toLowerCase() === name.toLowerCase());
}

export async function resetOpinionatedTags() {
  const forum = (await client.channels.fetch(
    config.DISCORD_CHANNEL_ID,
  )) as ForumChannel;

  const existingTags = forum.availableTags;
  const existingByName = new Map(
    existingTags.map((t) => [t.name.toLowerCase(), t]),
  );

  // Keep existing tags that match opinionated names (preserves IDs + thread references),
  // add missing ones, and keep any non-opinionated tags (e.g. kanban columns)
  const opinionatedNames = new Set(
    OPINIONATED_TAGS.map((t) => t.name.toLowerCase()),
  );
  const mergedTags = dedupeTagsByName([
    // Existing tags that match opinionated names (preserve their Discord IDs)
    ...existingTags.filter((t) => opinionatedNames.has(t.name.toLowerCase())),
    // New opinionated tags that don't exist yet
    ...OPINIONATED_TAGS.filter((t) => !existingByName.has(t.name.toLowerCase())),
    // Non-opinionated existing tags (kanban columns, etc.)
    ...existingTags.filter((t) => !opinionatedNames.has(t.name.toLowerCase())),
  ]);

  const added = OPINIONATED_TAGS.filter(
    (t) => !existingByName.has(t.name.toLowerCase()),
  );
  if (added.length > 0) {
    await forum.setAvailableTags(mergedTags);
  }

  const refreshed = await forum.fetch();
  store.availableTags = refreshed.availableTags;

  // Populate tagMap: opinionated tag name -> Discord tag ID
  store.tagMap.clear();
  for (const tag of OPINIONATED_TAGS) {
    const matchingTag = findTagByName(store.availableTags, tag.name);
    if (matchingTag) {
      store.tagMap.set(tag.name, matchingTag.id);
    }
  }

  logger.info(
    `Tag sync: ${added.length} new tags added, ${store.tagMap.size} mapped (${store.availableTags.length}/${TAG_BUDGET.total} slots used)`,
  );
}

/**
 * Mirror GitHub repo labels as Discord forum tags. GitHub is the source of
 * truth: the bot never creates labels there, so a label deleted on GitHub
 * simply stops being mirrored. Milestone labels are excluded because they grow
 * without bound and would exhaust the 20-tag forum budget.
 */
export async function syncLabelTags() {
  const labels = await octokit.paginate(octokit.rest.issues.listLabelsForRepo, {
    ...repoCredentials,
    per_page: 100,
  });

  const eligible = labels
    .filter((l) => !isMilestoneLabel(l.name))
    .filter((l) => !TYPE_TAG_NAMES.has(l.name));

  const skippedMilestones = labels.length - eligible.length;
  const withinBudget = eligible.slice(0, TAG_BUDGET.labels);

  if (eligible.length > TAG_BUDGET.labels) {
    logger.warn(
      `Label sync: ${eligible.length} labels eligible but only ${TAG_BUDGET.labels} tag slots reserved. ` +
        `Not mirrored: ${eligible
          .slice(TAG_BUDGET.labels)
          .map((l) => l.name)
          .join(", ")}`,
    );
  }

  const forum = (await client.channels.fetch(
    config.DISCORD_CHANNEL_ID,
  )) as ForumChannel;

  const existing = forum.availableTags;
  const newTags = withinBudget
    .filter((l) => !findTagByName(existing, l.name.slice(0, 20)))
    .map((l) => ({ name: l.name.slice(0, 20) }));

  if (newTags.length > 0) {
    const allTags = dedupeTagsByName([...existing, ...newTags]);
    if (allTags.length > TAG_BUDGET.total) {
      logger.warn(
        `Label sync: adding ${newTags.length} label tag(s) would exceed the ${TAG_BUDGET.total}-tag limit (${existing.length} used). Skipped.`,
      );
      return;
    }
    await forum.setAvailableTags(allTags);
  }

  const refreshed = await forum.fetch();
  store.availableTags = refreshed.availableTags;

  // Label tags share store.tagMap with the type tags, which is what
  // handleLabeled/handleUnlabeled already look up.
  for (const label of withinBudget) {
    const tag = findTagByName(store.availableTags, label.name.slice(0, 20));
    if (tag) store.tagMap.set(label.name, tag.id);
  }

  logger.info(
    `Label sync: ${withinBudget.length} label tags mapped, ${skippedMilestones} milestone label(s) skipped (${store.availableTags.length}/${TAG_BUDGET.total} slots used)`,
  );
}

/** Mirror a project single-select field's options as forum tags. */
export async function syncColumnTags(
  columns: ProjectColumn[],
  options: { budget: number; targetMap: Map<string, string>; field: string },
) {
  const { budget, targetMap, field } = options;
  const forum = (await client.channels.fetch(
    config.DISCORD_CHANNEL_ID,
  )) as ForumChannel;
  const existingTags = forum.availableTags;

  const existingTagNames = new Set(
    existingTags.map((t) => t.name.toLowerCase()),
  );

  const kanbanSlots = Math.min(columns.length, budget);
  const columnsToSync = columns.slice(0, kanbanSlots);

  if (columns.length > budget) {
    logger.warn(
      `${field}: Project has ${columns.length} options but only ${budget} reserved tag slots. Only syncing first ${budget}.`,
    );
  }

  // Filter columns that don't already exist as tags
  const newColumnTags = columnsToSync
    .filter((col) => !existingTagNames.has(col.name.slice(0, 20).toLowerCase()))
    .map((col) => {
      const truncated = col.name.slice(0, 20);
      if (col.name.length > 20) {
        logger.warn(
          `Kanban: Column name "${col.name}" truncated to "${truncated}" for Discord tag`,
        );
      }
      const emojiName = col.color
        ? COLUMN_COLOR_TO_EMOJI[col.color]
        : undefined;
      return {
        name: truncated,
        ...(emojiName && { emoji: { id: null, name: emojiName } }),
      };
    });

  // Build updated tag list: update existing kanban tags with emoji, add new ones
  const updatedExistingTags = existingTags.map((tag) => {
    const matchingCol = columnsToSync.find(
      (col) =>
        col.name.slice(0, 20).toLowerCase() === tag.name.toLowerCase(),
    );
    if (matchingCol?.color && COLUMN_COLOR_TO_EMOJI[matchingCol.color]) {
      return {
        ...tag,
        emoji: { id: null, name: COLUMN_COLOR_TO_EMOJI[matchingCol.color] },
      };
    }
    return tag;
  });

  const allTags = dedupeTagsByName([
    ...updatedExistingTags,
    ...newColumnTags,
  ]);

  // Check total budget
  if (allTags.length > TAG_BUDGET.total) {
    logger.warn(
      `${field}: Cannot create ${newColumnTags.length} tags -- would exceed ${TAG_BUDGET.total}-tag Discord limit (${existingTags.length} already used)`,
    );
    return;
  }

  // Always call setAvailableTags to ensure emoji is set on all tags
  if (newColumnTags.length > 0 || columnsToSync.some((col) => col.color)) {
    await forum.setAvailableTags(allTags);
  }

  // Refresh the forum and update store
  const refreshed = await forum.fetch();
  store.availableTags = refreshed.availableTags;

  targetMap.clear();
  for (const col of columnsToSync) {
    const truncated = col.name.slice(0, 20);
    const matchingTag = findTagByName(store.availableTags, truncated);
    if (matchingTag) {
      targetMap.set(col.name, matchingTag.id);
    }
  }

  logger.info(
    `${field}: ${targetMap.size} column tags synced (${store.availableTags.length}/${TAG_BUDGET.total} tag slots used)`,
  );
}

/**
 * Remove forum tags that no longer correspond to anything on GitHub, so the
 * forum mirrors the repo exactly. Deleting a tag also strips it from every
 * thread carrying it, so this must run only after every sync step succeeded —
 * a failed label sync would otherwise look identical to "all labels deleted".
 */
export async function pruneOrphanTags() {
  const known = new Set<string>([
    ...store.tagMap.values(),
    ...store.kanbanTagMap.values(),
    ...store.priorityTagMap.values(),
  ]);

  if (known.size === 0) {
    logger.warn(
      "Tag prune: no tags are mapped, which means the sync steps produced nothing. Skipping to avoid deleting every tag.",
    );
    return;
  }

  const forum = (await client.channels.fetch(
    config.DISCORD_CHANNEL_ID,
  )) as ForumChannel;

  const orphans = forum.availableTags.filter((t) => !known.has(t.id));

  // Everything except the issue-type tags is a triage or board decision, so
  // only moderators may apply it. Bug/Feature/Task stay open so a reporter can
  // classify their own thread when they create it.
  const kept = forum.availableTags
    .filter((t) => known.has(t.id))
    .map((t) => ({ ...t, moderated: !TYPE_TAG_NAMES.has(t.name) }));

  const moderationChanged = kept.some((t) => {
    const current = forum.availableTags.find((x) => x.id === t.id);
    return current && current.moderated !== t.moderated;
  });

  if (orphans.length === 0 && !moderationChanged) {
    logger.info(
      `Tag prune: forum matches GitHub, ${forum.availableTags.length} tag(s), nothing to change`,
    );
    return;
  }

  if (orphans.length > 0) {
    logger.warn(
      `Tag prune: removing ${orphans.length} tag(s) with no GitHub source: ${orphans
        .map((t) => `"${t.name}"`)
        .join(", ")}. They will also be removed from any thread using them.`,
    );
  }
  if (moderationChanged) {
    logger.info(
      `Tag prune: updating moderation flags (${kept.filter((t) => t.moderated).length} moderator-only, ${kept.filter((t) => !t.moderated).length} open)`,
    );
  }

  await forum.setAvailableTags(kept);
  const refreshed = await forum.fetch();
  store.availableTags = refreshed.availableTags;

  logger.info(
    `Tag prune: ${store.availableTags.length}/${TAG_BUDGET.total} tags remain`,
  );
}

export function syncKanbanTags(columns: ProjectColumn[]) {
  return syncColumnTags(columns, {
    budget: TAG_BUDGET.status,
    targetMap: store.kanbanTagMap,
    field: "Status",
  });
}

export function syncPriorityTags(columns: ProjectColumn[]) {
  return syncColumnTags(columns, {
    budget: TAG_BUDGET.priority,
    targetMap: store.priorityTagMap,
    field: "Priority",
  });
}

export async function updateKanbanTag(
  contentNodeId: string,
  newColumnName: string,
  // Defaults to Status so existing callers are unchanged; Priority passes its
  // own map so each field replaces only its own tag.
  tagMap: Map<string, string> = store.kanbanTagMap,
  field = "Kanban",
) {
  const newTagId = tagMap.get(newColumnName);
  if (!newTagId) {
    logger.warn(
      `${field}: No Discord tag found for column "${newColumnName}" -- column may not be synced`,
    );
    return;
  }

  await replaceGroupTag(
    contentNodeId,
    newTagId,
    new Set(tagMap.values()),
    field,
  );
}

export async function enrichThreadAfterIssueCreation(thread: Thread) {
  if (!thread.number) return;

  try {
    // LINK-02: Rename thread with [#N] suffix
    const channel = (await client.channels.fetch(thread.id)) as ThreadChannel;
    const suffix = ` [#${thread.number}]`;
    const maxBase = 100 - suffix.length;
    const newName = thread.title.slice(0, maxBase) + suffix;
    await channel.setName(newName);
    thread.title = newName;

    // LINK-01: Send bot message with GitHub issue URL
    const issueUrl = `https://github.com/${config.GITHUB_OWNER}/${config.GITHUB_REPOSITORY}/issues/${thread.number}`;
    await channel.send(`GitHub issue created: ${issueUrl}`);

    // LINK-03: Append Discord URL to GitHub issue body
    const discordUrl = `https://discord.com/channels/${channel.guildId}/${thread.id}/${thread.id}`;
    const updatedBody = `${thread.body}\n\n---\n[View on Discord](${discordUrl})`;
    await octokit.rest.issues.update({
      ...repoCredentials,
      issue_number: thread.number,
      body: updatedBody,
    });
    thread.body = updatedBody;
  } catch (err) {
    logger.warn(
      `Cross-link enrichment failed for thread ${thread.id}: ${err instanceof Error ? err.message : "Unknown error"}`,
    );
  }
}
