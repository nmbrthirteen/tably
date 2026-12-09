import { nameGroup } from "./ai.js";
import { enqueue, getTab, updateGroupTitle } from "./tabs.js";

// A new tab's title arrives in several updates while it loads. Naming waits
// for them to settle, and gives up waiting after the deadline.
const SETTLE_MS = 1500;
const DEADLINE_MS = 10000;

// groupId -> { siteName, newTabId, deadline, settleTimer, deadlineTimer }
const pendingNames = new Map();

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.title) {
    return;
  }

  for (const [groupId, pending] of pendingNames) {
    if (pending.newTabId === tabId) {
      settleThenRename(groupId, pending);
    }
  }
});

function settleThenRename(groupId, pending) {
  clearTimeout(pending.settleTimer);
  pending.settleTimer = setTimeout(() => void renameGroup(groupId), SETTLE_MS);
}

// Gives a group Tably made from a link a topic name in place of the site name,
// once the new tab has a title. The site name stays when the model is
// unavailable or the user renamed the group first.
export function nameLinkGroup(groupId, siteName, newTabId) {
  const pending = {
    siteName,
    newTabId,
    deadline: Date.now() + DEADLINE_MS,
    settleTimer: null,
    deadlineTimer: setTimeout(() => void renameGroup(groupId), DEADLINE_MS)
  };

  pendingNames.set(groupId, pending);

  // A fast page can set its title before the group exists, so naming starts
  // without waiting for another title update.
  settleThenRename(groupId, pending);
}

async function renameGroup(groupId) {
  const pending = pendingNames.get(groupId);

  if (!pending) {
    return;
  }

  const newTab = await getTab(pending.newTabId);

  // While loading, the title is often still the address. Wait for the page,
  // up to the deadline.
  if (newTab?.status === "loading" && Date.now() < pending.deadline) {
    settleThenRename(groupId, pending);
    return;
  }

  pendingNames.delete(groupId);
  clearTimeout(pending.settleTimer);
  clearTimeout(pending.deadlineTimer);

  const tabs = await chrome.tabs.query({ groupId });
  const titles = tabs.map((tab) => tab.title).filter(Boolean);

  if (titles.length === 0) {
    return;
  }

  const name = await nameGroup(titles);

  if (!name) {
    return;
  }

  await enqueue(async () => {
    const group = await getGroup(groupId);

    if (group?.title === pending.siteName) {
      await updateGroupTitle(groupId, name);
    }
  });
}

async function getGroup(groupId) {
  try {
    return await chrome.tabGroups.get(groupId);
  } catch {
    return null;
  }
}
