const NO_GROUP = -1;
const GROUP_TITLE = "Tably";
const WEB_PAGES = { url: [{ schemes: ["http", "https"] }] };

// Links and typed addresses often redirect before they land (302s, or wrapper
// pages such as google.com/url), so the final page is only known once the tab
// commits. Tabs are watched for this long while their redirects settle.
const REDIRECT_WATCH_MS = 10000;

// Address bar entries, search suggestions, and bookmarks mean "go to this
// page", so an open tab with that page wins over loading it again.
const GO_TO_PAGE_TRANSITIONS = new Set(["typed", "generated", "auto_bookmark"]);

// tabId -> { origin: "link" | "typed", openerId, createdAt, commits,
// createdGroupId }
const watchedTabs = new Map();

// Tabs created straight onto a web page, such as Alt+Enter in the address bar
// or opening a bookmark in a new tab. The user asked for a separate tab.
const explicitNewTabs = new Set();

// Events are processed one at a time. Reading the opener while an earlier
// event is still creating its group would create a second group.
let queue = Promise.resolve();

function enqueue(task) {
  queue = queue
    .then(task)
    .catch((error) => console.error("Tably failed to handle a tab", error));
}

chrome.tabs.onCreated.addListener((tab) => {
  if (isWebUrl(tab.pendingUrl || tab.url)) {
    explicitNewTabs.add(tab.id);
  }
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  // Registered before queueing because the first commit can arrive before
  // the queue reaches this tab.
  watchedTabs.set(details.tabId, {
    origin: "link",
    openerId: details.sourceTabId,
    createdAt: Date.now(),
    commits: 0,
    createdGroupId: NO_GROUP
  });

  enqueue(() => handleNavigationTarget(details));
}, WEB_PAGES);

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) {
    return;
  }

  const explicitNewTab = explicitNewTabs.delete(details.tabId);
  const goToPage =
    !explicitNewTab && GO_TO_PAGE_TRANSITIONS.has(details.transitionType);

  if (watchedTabs.has(details.tabId) || goToPage) {
    enqueue(() => handleCommit(details, goToPage));
  }
}, WEB_PAGES);

chrome.tabs.onRemoved.addListener((tabId) => {
  watchedTabs.delete(tabId);
  explicitNewTabs.delete(tabId);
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

  const createdGroupId = await groupWithOpener(opener, tab);
  const watch = watchedTabs.get(tabId);

  if (watch) {
    watch.createdGroupId = createdGroupId;
  }

  await activateTab(tab);
}

async function handleCommit(details, goToPage) {
  const { tabId, url, transitionQualifiers } = details;
  let watch = watchedTabs.get(tabId);

  if (watch) {
    watch.commits += 1;

    // Server redirects land in the first commit. Later commits only count
    // when a page redirected on its own. Anything else is the user browsing.
    const settling =
      watch.commits === 1 || transitionQualifiers.includes("client_redirect");

    if (!settling || Date.now() - watch.createdAt > REDIRECT_WATCH_MS) {
      watchedTabs.delete(tabId);
      watch = null;
    }
  }

  if (!watch) {
    if (!goToPage) {
      return;
    }

    watch = {
      origin: "typed",
      openerId: null,
      createdAt: Date.now(),
      commits: 1,
      createdGroupId: NO_GROUP
    };
    watchedTabs.set(tabId, watch);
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

  if (watch.origin === "typed") {
    await activateTab(openTab);
    await leaveTypedTab(tab);
    return;
  }

  await switchToOpenTab(openTab, tab);
  await dissolveIfOnlyOpenerLeft(watch.createdGroupId, watch.openerId);
}

// The typed tab returns to the page it showed before. A tab that was a new
// tab page, or had nothing before, closes. Going back works even when the
// worker just woke up, when the tab already reports the new address and the
// old one is lost.
async function leaveTypedTab(tab) {
  try {
    await chrome.tabs.goBack(tab.id);
  } catch {
    await closeTab(tab.id);
    return;
  }

  const after = await getTab(tab.id);

  if (after && !isWebUrl(after.pendingUrl || after.url)) {
    await closeTab(tab.id);
  }
}

async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch {
    // The tab is already gone.
  }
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
  await closeTab(newTab.id);
}

// Returns the id of a group Tably created, or NO_GROUP.
async function groupWithOpener(opener, tab) {
  // Grouping a pinned tab unpins it.
  if (opener.pinned || tab.pinned) {
    return NO_GROUP;
  }

  // Chrome usually puts the new tab in the opener's group by itself.
  if (opener.groupId !== NO_GROUP) {
    if (tab.groupId !== opener.groupId) {
      await groupTabs({ groupId: opener.groupId, tabIds: [tab.id] });
    }

    return NO_GROUP;
  }

  const groupId = await groupTabs({
    createProperties: { windowId: tab.windowId },
    tabIds: [opener.id, tab.id]
  });

  if (groupId !== NO_GROUP) {
    await updateGroupTitle(groupId, getGroupTitle(opener));
  }

  return groupId;
}

async function dissolveIfOnlyOpenerLeft(groupId, openerId) {
  if (groupId === NO_GROUP) {
    return;
  }

  const tabs = await chrome.tabs.query({ groupId });

  if (tabs.length === 1 && tabs[0].id === openerId) {
    try {
      await chrome.tabs.ungroup(openerId);
    } catch {
      // The opener closed in the meantime.
    }
  }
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

function isWebUrl(value) {
  return Boolean(value) && /^https?:/i.test(value);
}
