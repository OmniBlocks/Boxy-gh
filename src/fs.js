import fs from "fs/promises";
import path from "node:path";

export function reviewKey(owner, repo, prNum) {
  return `${owner}/${repo}#${prNum}`;
}

const fileLocks = new Map();
async function writeJsonAtomic(filePath, data) {
  const prev = fileLocks.get(filePath) || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf-8");
    await fs.rename(tmp, filePath);
  });
  fileLocks.set(filePath, next);
  return next;
}

export async function loadReviews() {
  try {
    const data = await fs.readFile(REVIEWS_FILE, "utf-8");
    return JSON.parse(data);
  } catch (err) {
    if (err.code === "ENOENT") {
      await fs.writeFile(REVIEWS_FILE, JSON.stringify({}, null, 2), "utf-8");
      return {};
    }
    throw err;
  }
}
export async function saveReviews(reviews) {
  await writeJsonAtomic(REVIEWS_FILE, reviews);
}
export async function loadNotebook() {
  try {
    const data = await fs.readFile(NOTEBOOK_FILE, "utf-8");
    return JSON.parse(data);
  } catch (err) {
    if (err.code === "ENOENT") {
      await fs.writeFile(NOTEBOOK_FILE, JSON.stringify({}, null, 2), "utf-8");
      return {};
    }
    throw err;
  }
}
export async function saveMemoryToFile(title, content) {
  const notebook = await loadNotebook();
  notebook[title] = content;
  await writeJsonAtomic(NOTEBOOK_FILE, notebook);
}
export async function loadStickyNotes() {
  try {
    const data = await fs.readFile(STICKY_NOTES_FILE, "utf-8");
    return JSON.parse(data);
  } catch (err) {
    if (err.code === "ENOENT") {
      await fs.writeFile(STICKY_NOTES_FILE, JSON.stringify({}, null, 2), "utf-8");
      return {};
    }
    throw err;
  }
}
export async function saveStickyNoteToFile(title, content) {
  const stickyNotes = await loadStickyNotes();

  stickyNotes[title] = {
    content: content,
    timestamp: new Date().toISOString()
  };

  const sortedKeys = Object.keys(stickyNotes).sort((a, b) => {
    return new Date(stickyNotes[b].timestamp) - new Date(stickyNotes[a].timestamp);
  });

  const limitedStickyNotes = {};
  for (let i = 0; i < Math.min(5, sortedKeys.length); i++) {
    limitedStickyNotes[sortedKeys[i]] = stickyNotes[sortedKeys[i]];
  }

  await writeJsonAtomic(STICKY_NOTES_FILE, limitedStickyNotes);
}
export async function createTodoListItem(title, description, metadata = {}) {
  const todoList = await loadTodoList() || {};
  const newId = Date.now().toString();
  todoList[newId] = {
    title,
    description,
    completed: false,
    sourceRepoOwner: metadata.sourceRepoOwner || null,
    sourceRepoName: metadata.sourceRepoName || null,
    sourceIssueNumber: metadata.sourceIssueNumber || null,
    sourceInstallationId: metadata.sourceInstallationId || null,
    sourceAuthorRole: metadata.sourceAuthorRole || "NONE",
    attempts: 0
  };
  await saveTodoList(todoList);
}
export async function loadTodoList() {
  try {
    const data = await fs.readFile(TODO_LIST_FILE, "utf-8");
    return JSON.parse(data);
  } catch (err) {
    if (err.code === "ENOENT") {
      await fs.writeFile(TODO_LIST_FILE, JSON.stringify({}, null, 2), "utf-8");
      return {};
    }
    throw err;
  }
}
export async function saveTodoList(todoList) {
  await writeJsonAtomic(TODO_LIST_FILE, todoList);
}
export async function loadContainerMap() {
  try {
    const data = await fs.readFile(CONTAINERS_FILE, "utf-8");
    return JSON.parse(data);
  } catch (err) {
    if (err.code === "ENOENT") {
      await fs.writeFile(CONTAINERS_FILE, JSON.stringify({}, null, 2), "utf-8");
      return {};
    }
    throw err;
  }
}
export async function saveContainerMap(containerMap) {
  await writeJsonAtomic(CONTAINERS_FILE, containerMap);
}

export const NOTEBOOK_FILE = path.resolve("./boxy_notebook.json");
export const STICKY_NOTES_FILE = path.resolve("./boxy_sticky_notes.json"); 
export const TODO_LIST_FILE = path.resolve("./boxy_todo_list.json");
export const REVIEWS_FILE = path.resolve("./boxy_reviews.json");
export const REVERT_FILE = path.resolve("./boxy_revert_pending.json");
export const CONTAINERS_FILE = path.resolve("./boxy_containers.json");
