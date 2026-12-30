import fs from "fs/promises";
import path from "node:path";

export function reviewKey(owner, repo, prNum) {
  return `${owner}/${repo}#${prNum}`;
}

const fileLocks = new Map();

function withFileLock(filePath, fn) {
  const prev = fileLocks.get(filePath) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  fileLocks.set(filePath, next);
  return next;
}

async function writeJsonAtomicUnlocked(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), "utf-8");
  await fs.rename(tmp, filePath);
}

async function writeJsonAtomic(filePath, data) {
  return withFileLock(filePath, () => writeJsonAtomicUnlocked(filePath, data));
}

async function readJsonOrInitUnlocked(filePath) {
  try {
    const data = await fs.readFile(filePath, "utf-8");
    return JSON.parse(data);
  } catch (err) {
    if (err.code === "ENOENT") {
      await writeJsonAtomicUnlocked(filePath, {});
      return {};
    }
    throw err;
  }
}

export async function loadReviews() {
  return readJsonOrInitUnlocked(REVIEWS_FILE);
}
export async function saveReviews(reviews) {
  await writeJsonAtomic(REVIEWS_FILE, reviews);
}

export async function loadNotebook() {
  return readJsonOrInitUnlocked(NOTEBOOK_FILE);
}
export async function saveMemoryToFile(title, content) {
  return withFileLock(NOTEBOOK_FILE, async () => {
    const notebook = await readJsonOrInitUnlocked(NOTEBOOK_FILE);
    notebook[title] = content;
    await writeJsonAtomicUnlocked(NOTEBOOK_FILE, notebook);
  });
}
export async function deleteMemoryFromFile(title) {
  return withFileLock(NOTEBOOK_FILE, async () => {
    const notebook = await readJsonOrInitUnlocked(NOTEBOOK_FILE);
    if (!Object.hasOwn(notebook, title)) {
      return false;
    }
    delete notebook[title];
    await writeJsonAtomicUnlocked(NOTEBOOK_FILE, notebook);
    return true;
  });
}

export async function loadStickyNotes() {
  return readJsonOrInitUnlocked(STICKY_NOTES_FILE);
}
export async function saveStickyNoteToFile(title, content) {
  return withFileLock(STICKY_NOTES_FILE, async () => {
    const stickyNotes = await readJsonOrInitUnlocked(STICKY_NOTES_FILE);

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

    await writeJsonAtomicUnlocked(STICKY_NOTES_FILE, limitedStickyNotes);
  });
}

export async function createTodoListItem(title, description, metadata = {}) {
  return withFileLock(TODO_LIST_FILE, async () => {
    const todoList = (await readJsonOrInitUnlocked(TODO_LIST_FILE)) || {};
    let idNum = Date.now();
    while (Object.hasOwn(todoList, String(idNum))) {
      idNum++;
    }
    const newId = String(idNum);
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
    await writeJsonAtomicUnlocked(TODO_LIST_FILE, todoList);
  });
}
export async function loadTodoList() {
  return readJsonOrInitUnlocked(TODO_LIST_FILE);
}
export async function saveTodoList(todoList) {
  await writeJsonAtomic(TODO_LIST_FILE, todoList);
}
export async function loadSchedule() {
  return readJsonOrInitUnlocked(SCHEDULE_FILE);
}
export async function saveSchedule(schedule) {
  await writeJsonAtomic(SCHEDULE_FILE, schedule);
}

export async function createScheduleEntry(entry) {
  return withFileLock(SCHEDULE_FILE, async () => {
    const schedule = (await readJsonOrInitUnlocked(SCHEDULE_FILE)) || {};
    if (Object.keys(schedule).length >= 25) {
      throw new Error("Schedule is full (max 25 active items). Cancel an old one first.");
    }
    let idNum = Date.now();
    while (Object.hasOwn(schedule, String(idNum))) {
      idNum++;
    }
    const newId = String(idNum);
    schedule[newId] = {
      title: entry.title,
      message: entry.message,
      mode: entry.mode === "task" ? "task" : "reminder",
      nextRunAt: entry.nextRunAt, 
      intervalMs: entry.intervalMs || null,
      repeatLabel: entry.repeatLabel || null,
      sourceRepoOwner: entry.sourceRepoOwner || null,
      sourceRepoName: entry.sourceRepoName || null,
      sourceIssueNumber: entry.sourceIssueNumber || null,
      sourceInstallationId: entry.sourceInstallationId || null,
      sourceAuthorRole: entry.sourceAuthorRole || "NONE",
      createdBy: entry.createdBy || null,
      attempts: 0,
      createdAt: new Date().toISOString()
    };
    await writeJsonAtomicUnlocked(SCHEDULE_FILE, schedule);
    return { id: newId, entry: schedule[newId] };
  });
}
export async function deleteScheduleEntry(id) {
  return withFileLock(SCHEDULE_FILE, async () => {
    const schedule = (await readJsonOrInitUnlocked(SCHEDULE_FILE)) || {};
    if (!Object.hasOwn(schedule, String(id))) {
      return false;
    }
    delete schedule[String(id)];
    await writeJsonAtomicUnlocked(SCHEDULE_FILE, schedule);
    return true;
  });
}

export async function loadContainerMap() {
  return readJsonOrInitUnlocked(CONTAINERS_FILE);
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
export const SCHEDULE_FILE = path.resolve("./boxy_schedule.json");