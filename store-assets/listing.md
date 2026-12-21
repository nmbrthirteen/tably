# Store Listing Draft

## Short Description

Group tabs opened from links and jump into them.

## Detailed Description

Tably keeps link trails together.

When you open a link in a new tab, Tably creates a native browser tab group with the original tab and the new tab. If the original tab is already grouped, the new tab joins that group. Then Tably switches you into the new tab.

If the page is already open in another tab, Tably takes you there and closes the duplicate. The same happens when you type an address or pick a bookmark for a page you already have open.

New groups are named after the original tab's website. Existing groups keep their name.

Click the toolbar icon or press Option+Shift+T to tidy a window. Tably sorts loose tabs into topic groups with Chrome's built-in AI, which runs on your device. It closes duplicate tabs, puts recently used groups first, and collapses the rest. A window with 8 or more loose tabs groups itself automatically.

Nothing to set up. It just runs.

## Single Purpose

Tably organizes your tabs into native tab groups.

## Permission Justification

Tably uses `tabGroups` to create and update native Chromium tab groups.

Tably uses `tabs` to read the original tab URL, name the group after the website, and find a tab that already has the linked page open.

Tably uses `storage` to remember which group each tab is in, so it can ungroup the last tab left in a group. This holds only tab and group ids, stays in memory, and clears when the browser closes.

Tably uses `webNavigation` to learn which tab opened a new tab, where a link lands after redirects, and when you typed an address or picked a bookmark. It runs no content script, does not read page content, collect browsing data, or send anything to a server.

## Test Instructions

Install the extension, open any website, then Command-click, Control-click, middle-click, or context-menu open a link in a new tab. Confirm that the original tab and opened tab are placed in a native tab group and that the opened tab becomes active.

Open several tabs on two topics, then click the Tably toolbar icon. Confirm that the tabs are sorted into named groups.
