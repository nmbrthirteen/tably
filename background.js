const NO_GROUP = -1;
const GROUP_TITLE = "Tably";
const WEB_PAGES = { url: [{ schemes: ["http", "https"] }] };

// Links often redirect before they land (302s, or wrapper pages such as
// google.com/url), so the final page is only known once the new tab commits.
// New tabs are watched for this long while their redirects settle.
const REDIRECT_WATCH_MS = 10000;

// Closing or moving a whole group passes through a one-tab state, so a group
// must still have one tab after this long before it is ungrouped.
const LONE_TAB_DELAY_MS = 500;

// Chrome rejects tab edits while the user drags a tab, so ungrouping retries
// at the same interval.
const LONE_TAB_ATTEMPTS = 20;
const TAB_GROUPS_KEY = "tabGroups";

// tabId -> { openerId, createdAt, commits }
const watchedTabs = new Map();

// tabId -> groupId for grouped tabs. Browser events do not say which group a
// tab left. Mirrored to session storage because the worker stops when idle.
let tabGroupIds = null;

// Events are processed one at a time. Reading the opener while an earlier
// event is still creating its group would create a second group.
let queue = Promise.resolve();

function enqueue(task) {
  queue = queue
    .then(task)
    .catch((error) => console.error("Tably failed to handle a tab", error));
}

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  // Registered before queueing because the first commit can arrive before
  // the queue reaches this tab.
  watchedTabs.set(details.tabId, {
    openerId: details.sourceTabId,
    createdAt: Date.now(),
    commits: 0
  });

  enqueue(() => handleNavigationTarget(details));
}, WEB_PAGES);

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0 && watchedTabs.has(details.tabId)) {
    enqueue(() => handleCommit(details));
  }
}, WEB_PAGES);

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
  watchedTabs.delete(tabId);

  enqueue(() =>
    isWindowClosing
      ? recordGroup(tabId, NO_GROUP)
      : handleGroupChange(tabId, NO_GROUP)
  );
});

async function handleNavigationTarget({ sourceTabId, tabId, url }) {
  const [opener, tab] = await Promise.all([getTab(sourceTabId), getTab(tabId)]);

  // Popups and tabs moved to other windows often rely on window.opener
  // (sign-in, payments), so Tably leaves them alone.
  if (!opener || !tab || opener.windowId !== tab.windowId) {
    watchedTabs.delete(tabId);
    return;
  }

  const openTab = await findOpenTab(url, {
    excludeIds: [opener.id, tab.id],
    incognito: tab.incognito,
    windowId: opener.windowId,
    groupId: opener.groupId
  });

  if (openTab) {
    watchedTabs.delete(tabId);
    await switchToOpenTab(openTab, tab);
    return;
  }

  await groupWithOpener(opener, tab);
  await activateTab(tab);
}

async function handleCommit({ tabId, url, transitionQualifiers }) {
  const watch = watchedTabs.get(tabId);

  if (!watch) {
    return;
  }

  watch.commits += 1;

  // Server redirects land in the first commit. Later commits only count when
  // a page redirected on its own. Anything else is the user browsing on.
  const settling =
    watch.commits === 1 || transitionQualifiers.includes("client_redirect");

  if (!settling || Date.now() - watch.createdAt > REDIRECT_WATCH_MS) {
    watchedTabs.delete(tabId);
    return;
  }

  const tab = await getTab(tabId);

  if (!tab) {
    watchedTabs.delete(tabId);
    return;
  }

  const openTab = await findOpenTab(url, {
    excludeIds: [watch.openerId, tab.id],
    incognito: tab.incognito,
    windowId: tab.windowId,
    groupId: tab.groupId
  });

  if (!openTab) {
    return;
  }

  watchedTabs.delete(tabId);
  await switchToOpenTab(openTab, tab);
}

async function findOpenTab(url, { excludeIds, incognito, windowId, groupId }) {
  const target = normalizeUrl(url);

  if (!target) {
    return null;
  }

  const tabs = await chrome.tabs.query({ windowType: "normal" });

  const rank = (tab) => {
    if (tab.windowId !== windowId) {
      return 2;
    }

    return groupId !== NO_GROUP && tab.groupId === groupId ? 0 : 1;
  };

  const matches = tabs.filter(
    (tab) =>
      !excludeIds.includes(tab.id) &&
      tab.incognito === incognito &&
      normalizeUrl(tab.pendingUrl || tab.url) === target
  );

  matches.sort(
    (a, b) => rank(a) - rank(b) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)
  );

  return matches[0] ?? null;
}

async function switchToOpenTab(openTab, newTab) {
  // Activate first so the browser does not briefly select a neighbor tab
  // when the duplicate closes.
  await activateTab(openTab);

  try {
    await chrome.tabs.remove(newTab.id);
  } catch {
    // The user may have closed the duplicate already.
  }
}

async function groupWithOpener(opener, tab) {
  // Grouping a pinned tab unpins it.
  if (opener.pinned || tab.pinned) {
    return;
  }

  // Chrome usually puts the new tab in the opener's group by itself.
  if (opener.groupId !== NO_GROUP) {
    if (tab.groupId !== opener.groupId) {
      await groupTabs({ groupId: opener.groupId, tabIds: [tab.id] });
    }

    return;
  }

  const groupId = await groupTabs({
    createProperties: { windowId: tab.windowId },
    tabIds: [opener.id, tab.id]
  });

  if (groupId !== NO_GROUP) {
    await updateGroupTitle(groupId, getGroupTitle(opener));
  }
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

async function groupTabs(options) {
  try {
    return await chrome.tabs.group(options);
  } catch {
    // A tab or group closed before grouping finished.
    return NO_GROUP;
  }
}

async function updateGroupTitle(groupId, title) {
  try {
    await chrome.tabGroups.update(groupId, { title });
  } catch {
    // The group may already be gone.
  }
}

function getGroupTitle(tab) {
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

async function activateTab(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    // The tab or window may already be gone.
  }
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

// Two addresses count as the same page when they differ only by fragment or
// a trailing slash.
function normalizeUrl(value) {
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
