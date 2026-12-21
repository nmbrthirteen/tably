import { MAX_TABS_PER_PROMPT, sortTabs } from "./ai.js";
import {
  NO_GROUP,
  closeTab,
  enqueue,
  getSiteName,
  groupTabs,
  isWebUrl,
  normalizeUrl,
  updateGroupTitle
} from "./tabs.js";

export const TIDY_COMMAND = "tidy-tabs";

// A window tidies itself once this many tabs sit outside any group.
const AUTO_TIDY_MIN_UNGROUPED = 8;

// Waits for a burst of tab loads to finish before counting.
const AUTO_TIDY_DELAY_MS = 5000;

// Tabs that fit no topic stay ungrouped, so the count can stay high after a
// tidy. The cooldown, which any tidy restarts, keeps those windows from
// tidying on every page load.
const AUTO_TIDY_COOLDOWN_MS = 10 * 60 * 1000;

const tidyingWindows = new Set();
const autoTidyTimers = new Map();
const lastAutoTidy = new Map();

export function registerTidyTriggers() {
  chrome.action.onClicked.addListener((tab) => {
    void tidyWindow(tab.windowId, { full: true });
  });

  chrome.commands.onCommand.addListener((command, tab) => {
    if (command === TIDY_COMMAND && tab) {
      void tidyWindow(tab.windowId, { full: true });
    }
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "complete") {
      scheduleAutoTidy(tab.windowId);
    }
  });

  chrome.windows.onRemoved.addListener((windowId) => {
    clearTimeout(autoTidyTimers.get(windowId));
    autoTidyTimers.delete(windowId);
    lastAutoTidy.delete(windowId);
  });
}

export function isTidying(windowId) {
  return tidyingWindows.has(windowId);
}

// A full tidy (button or shortcut) closes duplicates, groups ungrouped tabs,
// orders groups by recent use, and collapses all but the active group. The
// automatic tidy only groups, so tabs never close or jump while you browse.
export async function tidyWindow(windowId, { full }) {
  if (tidyingWindows.has(windowId)) {
    return;
  }

  tidyingWindows.add(windowId);
  lastAutoTidy.set(windowId, Date.now());

  if (full) {
    await setBusy(true);
  }

  try {
    if (full) {
      await enqueue(() => closeDuplicates(windowId));
    }

    // Planning waits on the model for seconds, so it runs outside the queue.
    // Link handling stays instant, and applyPlan re-checks every tab.
    const plan = await planGroups(windowId);

    await enqueue(() => applyPlan(windowId, plan));

    if (full) {
      await enqueue(() => orderAndCollapse(windowId));
    }
  } finally {
    tidyingWindows.delete(windowId);

    if (full) {
      await setBusy(false);
    }
  }
}

function scheduleAutoTidy(windowId) {
  clearTimeout(autoTidyTimers.get(windowId));

  autoTidyTimers.set(
    windowId,
    setTimeout(() => {
      autoTidyTimers.delete(windowId);
      void maybeAutoTidy(windowId);
    }, AUTO_TIDY_DELAY_MS)
  );
}

async function maybeAutoTidy(windowId) {
  if (Date.now() - (lastAutoTidy.get(windowId) ?? 0) < AUTO_TIDY_COOLDOWN_MS) {
    return;
  }

  const ungrouped = await chrome.tabs.query({
    windowId,
    windowType: "normal",
    pinned: false,
    groupId: NO_GROUP
  });

  if (ungrouped.length < AUTO_TIDY_MIN_UNGROUPED) {
    return;
  }

  await tidyWindow(windowId, { full: false });
}

async function closeDuplicates(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const byPage = new Map();

  for (const tab of tabs) {
    const page = normalizeUrl(tab.pendingUrl || tab.url);

    if (page) {
      byPage.set(page, [...(byPage.get(page) ?? []), tab]);
    }
  }

  for (const copies of byPage.values()) {
    if (copies.length < 2) {
      continue;
    }

    copies.sort(compareKeepFirst);

    for (const tab of copies.slice(1)) {
      // Pinned and playing tabs are never closed.
      if (!tab.pinned && !tab.audible) {
        await closeTab(tab.id);
      }
    }
  }
}

// The copy to keep: the active one, then one playing sound, pinned, grouped,
// and finally the most recently used.
function compareKeepFirst(a, b) {
  const score = (tab) =>
    (tab.active ? 8 : 0) +
    (tab.audible ? 4 : 0) +
    (tab.pinned ? 2 : 0) +
    (tab.groupId !== NO_GROUP ? 1 : 0);

  return score(b) - score(a) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
}

// Returns [{ groupId, name, tabIds }]. groupId is an existing group, or
// NO_GROUP for a group to create.
async function planGroups(windowId) {
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId })
  ]);

  const candidates = tabs.filter((tab) => !tab.pinned && tab.groupId === NO_GROUP);

  if (candidates.length === 0) {
    return [];
  }

  const existing = groups.map((group) => ({
    groupId: group.id,
    name: group.title,
    tabTitles: tabs.filter((tab) => tab.groupId === group.id).map((tab) => tab.title)
  }));

  return (await planWithModel(candidates, existing)) ?? planBySite(candidates, existing);
}

async function planWithModel(candidates, existing) {
  // New groups from earlier batches join `known` so later batches can add to
  // them instead of creating a second group with a similar name.
  const known = [...existing];
  const plan = new Map();

  for (let start = 0; start < candidates.length; start += MAX_TABS_PER_PROMPT) {
    const batch = candidates.slice(start, start + MAX_TABS_PER_PROMPT);
    const answer = await sortTabs(
      batch.map((tab) => ({ title: tab.title, site: getSiteName(tab) })),
      known.map((group) => ({ title: group.name, tabTitles: group.tabTitles }))
    );

    if (!answer) {
      // Without the model for the first batch, the site plan covers it all.
      // A later failure keeps the topic groups made so far and leaves the
      // rest loose, so site groups never mix with topic groups.
      if (start === 0) {
        return null;
      }

      break;
    }

    for (const group of answer.groups) {
      const target = group.existing === -1 ? null : known[group.existing];
      const members = group.tabs.map((index) => batch[index]);
      const key = target ?? { groupId: NO_GROUP, name: group.name, tabTitles: [] };

      if (!target) {
        known.push(key);
      }

      key.tabTitles.push(...members.map((tab) => tab.title));
      addToPlan(plan, key, members.map((tab) => tab.id));
    }
  }

  return [...plan.values()];
}

function planBySite(candidates, existing) {
  const plan = new Map();
  const bySite = new Map();

  for (const tab of candidates) {
    if (isWebUrl(tab.pendingUrl || tab.url)) {
      const site = getSiteName(tab);
      bySite.set(site, [...(bySite.get(site) ?? []), tab.id]);
    }
  }

  for (const [site, tabIds] of bySite) {
    const match = existing.find((group) => group.name === site);
    const key = match ?? { groupId: NO_GROUP, name: site, tabTitles: [] };

    addToPlan(plan, key, tabIds);
  }

  return [...plan.values()];
}

// Plan entries are keyed by the group object so tabs from several batches
// land in one group.
function addToPlan(plan, key, tabIds) {
  const entry = plan.get(key) ?? { groupId: key.groupId, name: key.name, tabIds: [] };

  entry.tabIds.push(...tabIds);
  plan.set(key, entry);
}

async function applyPlan(windowId, plan) {
  // The model took seconds, so tabs may have closed, moved, or been grouped
  // by hand in the meantime. Only tabs that are still loose get grouped.
  const loose = new Set(
    (await chrome.tabs.query({ windowId, pinned: false, groupId: NO_GROUP })).map(
      (tab) => tab.id
    )
  );
  const liveGroups = new Set(
    (await chrome.tabGroups.query({ windowId })).map((group) => group.id)
  );

  for (const entry of plan) {
    const tabIds = entry.tabIds.filter((id) => loose.has(id));

    if (entry.groupId !== NO_GROUP) {
      if (tabIds.length > 0 && liveGroups.has(entry.groupId)) {
        await groupTabs({ groupId: entry.groupId, tabIds });
      }

      continue;
    }

    // A group of one is clutter.
    if (tabIds.length < 2) {
      continue;
    }

    const groupId = await groupTabs({ createProperties: { windowId }, tabIds });

    if (groupId !== NO_GROUP) {
      await updateGroupTitle(groupId, entry.name);
    }
  }
}

async function orderAndCollapse(windowId) {
  const [tabs, groups] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId })
  ]);

  const lastUsed = (groupId) =>
    Math.max(0, ...tabs.filter((tab) => tab.groupId === groupId).map((tab) => tab.lastAccessed ?? 0));
  const size = (groupId) => tabs.filter((tab) => tab.groupId === groupId).length;

  groups.sort((a, b) => lastUsed(b.id) - lastUsed(a.id));

  // Groups go right after pinned tabs, most recent first. Loose tabs end up
  // after the last group.
  let index = tabs.filter((tab) => tab.pinned).length;

  for (const group of groups) {
    try {
      await chrome.tabGroups.move(group.id, { index });
    } catch {
      // The group closed in the meantime.
    }

    index += size(group.id);
  }

  const activeGroupId = tabs.find((tab) => tab.active)?.groupId ?? NO_GROUP;

  for (const group of groups) {
    if (group.id !== activeGroupId && !group.collapsed) {
      try {
        await chrome.tabGroups.update(group.id, { collapsed: true });
      } catch {
        // The group closed in the meantime.
      }
    }
  }
}

async function setBusy(busy) {
  try {
    await chrome.action.setBadgeText({ text: busy ? "…" : "" });
  } catch (error) {
    console.warn("Tably could not update its toolbar badge", error);
  }
}
