import { Request } from "express";

interface Thread {
  id: string;
  title: string;
  appliedTags: string[];
  number?: number;
  body?: string;
  node_id?: string;
  comments: ThreadComment[];
  closed?: boolean; // GitHub issue state; an open issue's thread can still be archived
  archived: boolean | null;
  locked: boolean | null;
  lockLocking?: boolean;
}

interface ThreadComment {
  id: string;
  git_id: number;
}

interface GitIssue {
  title: string;
  body: string;
  number: number;
  node_id: string;
  locked: boolean;
  state: "open" | "closed";
  created_at: string;
  labels: { name: string }[];
  user?: { login: string } | null;
  pull_request?: unknown; // set when the "issue" is really a pull request
  type?: { name: string } | null;
}

// eslint-disable-next-line no-unused-vars
type GithubHandlerFunction = (req: Request) => Promise<void>;

interface ProjectColumn {
  id: string;
  name: string;
  color?: string; // GitHub Project column color enum (e.g., "GREEN", "BLUE")
}

export {
  Thread,
  ThreadComment,
  GitIssue,
  GithubHandlerFunction,
  ProjectColumn,
};
