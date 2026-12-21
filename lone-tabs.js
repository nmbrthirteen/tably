import { NO_GROUP, enqueue } from "./tabs.js";
import { isTidying } from "./tidy.js";

// Closing or moving a whole group passes through a one-tab state, so a group
// must still have one tab after this long before it is ungrouped.
const LONE_TAB_DELAY_MS = 500;

// Chrome rejects tab edits while the user drags a tab, and a running tidy may
// be about to add tabs to the group. Both wait at the same interval.
const LONE_TAB_ATTEMPTS = 20;
const TAB_GROUPS_KEY = "tabGroups";

// tabId -> groupId for grouped tabs. Browser events do not say which group a
// tab left. Mirrored to session storage because the worker stops when idle.
let tabGroupIds = null;

export function registerLoneTabTriggers() {
  chrome.runtime.onInstalled.addListener(() => enqueue(recordOpenTabs));
  chrome.runtime.onStartup.addListener(() => enqueue(recordOpenTabs));

  chrome.tabs.onCreated.addListener((tab) => {
    enqueue(() => recordGroup(tab.id, tab.groupId));
  });

  chrome.tabs.onUpdated.addListener((tabId, { groupId }) => {
    if (groupId !== undefined) {
      enqueue(() => handleGroupChange(tabId, groupId));
    }
  });

  chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    enqueue(async () => {
      const groupId = await recordGroup(removedTabId, NO_GROUP);
      await recordGroup(addedTabId, groupId);
    });
  });

  chrome.tabs.onRemoved.addListener((tabId, { isWindowClosing }) => {
    enqueue(() =>
      isWindowClosing
        ? recordGroup(tabId, NO_GROUP)
        : handleGroupChange(tabId, NO_GROUP)
    );
  });
}

async function handleGroupChange(tabId, groupId) {
  const previousGroupId = await recordGroup(tabId, groupId);

  if (previousGroupId !== NO_GROUP && previousGroupId !== groupId) {
    scheduleLoneTabCheck(previousGroupId, LONE_TAB_ATTEMPTS);
  }
}

function scheduleLoneTabCheck(groupId, attemptsLeft) {
  setTimeout(
    () => enqueue(() => ungroupLoneTab(groupId, attemptsLeft - 1)),
    LONE_TAB_DELAY_MS
  );
}

async function ungroupLoneTab(groupId, attemptsLeft) {
  const tabs = await chrome.tabs.query({ groupId });

  if (tabs.length !== 1) {
    return;
  }

  if (attemptsLeft > 0 && isTidying(tabs[0].windowId)) {
    scheduleLoneTabCheck(groupId, attemptsLeft);
    return;
  }

  try {
    await chrome.tabs.ungroup(tabs[0].id);
  } catch (error) {
    if (attemptsLeft === 0) {
      throw error;
    }

    scheduleLoneTabCheck(groupId, attemptsLeft);
  }
}

async function recordOpenTabs() {
  tabGroupIds = await readOpenTabGroupIds();
  await saveTabGroupIds();
}

async function readOpenTabGroupIds() {
  const tabs = await chrome.tabs.query({});

  return new Map(
    tabs
      .filter((tab) => tab.groupId !== NO_GROUP)
      .map((tab) => [tab.id, tab.groupId])
  );
}

// Returns the group the tab was in before.
async function recordGroup(tabId, groupId) {
  tabGroupIds ??= await loadTabGroupIds();

  const previousGroupId = tabGroupIds.get(tabId) ?? NO_GROUP;

  if (previousGroupId === groupId) {
    return previousGroupId;
  }

  if (groupId === NO_GROUP) {
    tabGroupIds.delete(tabId);
  } else {
    tabGroupIds.set(tabId, groupId);
  }

  await saveTabGroupIds();
  return previousGroupId;
}

async function loadTabGroupIds() {
  const { [TAB_GROUPS_KEY]: entries } =
    await chrome.storage.session.get(TAB_GROUPS_KEY);

  // Nothing is stored yet after the extension is turned off and on again.
  return Array.isArray(entries) ? new Map(entries) : readOpenTabGroupIds();
}

async function saveTabGroupIds() {
  await chrome.storage.session.set({ [TAB_GROUPS_KEY]: [...tabGroupIds] });
}
