export const NO_GROUP = -1;
const GROUP_TITLE = "Tably";

// Tab events, tidy changes, and group renames run one at a time. Reading the
// opener while an earlier task is still creating its group would create a
// second group, and tidy must not move tabs a link handler is grouping.
let queue = Promise.resolve();

export function enqueue(task) {
  queue = queue
    .then(task)
    .catch((error) => console.error("Tably failed to update tabs", error));

  // Resolves with the task's result, or undefined when it failed.
  return queue;
}

export async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // The tab is already gone.
  }
}

export async function groupTabs(options) {
  try {
    return await chrome.tabs.group(options);
  } catch {
    // A tab or group closed before grouping finished.
    return NO_GROUP;
  }
}

export async function updateGroupTitle(groupId, title) {
  try {
    await chrome.tabGroups.update(groupId, { title });
  } catch {
    // The group may already be gone.
  }
}

export function getSiteName(tab) {
  try {
    const url = new URL(tab.url || tab.pendingUrl);

    // Browser pages such as chrome://newtab have a hostname too.
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return GROUP_TITLE;
    }

    return url.hostname.replace(/^www\./, "") || GROUP_TITLE;
  } catch {
    return GROUP_TITLE;
  }
}

export async function activateTab(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    // The tab or window may already be gone.
  }
}

export async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

// Two addresses count as the same page when they differ only by fragment or
// a trailing slash.
export function normalizeUrl(value) {
  if (!value) {
    return null;
  }

  try {
    const url = new URL(value);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }

    url.hash = "";

    if (url.pathname.length > 1 && url.pathname.endsWith("/")) {
      url.pathname = url.pathname.slice(0, -1);
    }

    return url.href;
  } catch {
    return null;
  }
}

export function isWebUrl(value) {
  return Boolean(value) && /^https?:/i.test(value);
}
