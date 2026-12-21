# Tably

Tably is a tiny Chromium extension that groups tabs opened from links and jumps you into the new tab.

That is the whole product. Nothing to set up.

## Behavior

- Open a link in a new tab with Command-click, Control-click, middle-click, or the browser context menu. Links that use `target="_blank"` behave the same way.
- Tably creates a native tab group with the original tab and the new tab.
- New groups are named after the original tab's website.
- If the original tab is already grouped, the new tab joins that group.
- Tably switches to the new tab.
- If the link's page is already open in another tab, Tably switches to that tab and closes the duplicate. This also works when the link redirects to that page. Tabs in the original tab's group come first, then the current window, then other windows.
- If you type an address or pick a bookmark for a page that is already open, Tably switches to that tab. A new tab page you typed into closes. A web page you typed over goes back to what it showed. Opening a separate tab on purpose, such as Alt+Enter, still opens one.
- When a group drops to one tab, Tably ungroups that tab. This applies to every group, including ones you made yourself. A new group you start with one tab stays.
- Tabs opened from a pinned tab are not grouped, so the pinned tab stays pinned.

## Tidy tabs

Click the Tably toolbar icon or press Option+Shift+T (Alt+Shift+T on Windows and Linux) to tidy the current window.

- Tably sorts loose tabs into topic groups with Chrome's built-in AI model, Gemini Nano. It runs on your device.
- Your existing groups keep their names. Loose tabs that fit one join it.
- Duplicate tabs close. Tably keeps the active, playing, or pinned copy, or else the most recently used one.
- Groups move right after pinned tabs, most recently used first. Loose tabs go to the end.
- Every group except the active one collapses.

A window also tidies itself once 8 tabs sit outside any group. This automatic tidy only groups tabs. It never closes, moves, or collapses anything, and it waits 10 minutes before running again.

When Tably makes a group from a link, it first names the group after the website. Once the new page loads, the model gives the group a topic name, unless you renamed it already.

Without the built-in model, Tably groups loose tabs by website, and link groups keep the website name. The model needs desktop Chrome 138 or later and about 22 GB of free disk space.

## Permissions

Tably asks for:

- `tabGroups`, to create and update native Chromium tab groups.
- `tabs`, to read the original tab URL and name the group after the website.
- `webNavigation`, to learn which tab opened a new tab, where a link lands after redirects, and when you typed an address or picked a bookmark.
- `storage`, to remember which group each tab is in until the browser closes.

It runs no content script and does not read page content.

## Browser Support

Tably is built for Chromium-based browsers with Manifest V3 and native tab groups.

It works in Chrome and should work in Chromium-based browsers that support the same extension APIs.

## Install Locally

1. Open `chrome://extensions` in a Chromium-based browser.
2. Enable Developer Mode.
3. Choose Load unpacked.
4. Select this folder.

## Privacy

Tably does not collect, transmit, sell, or store personal data.

It has zero analytics, tracking, remote code, or servers.

## License

MIT
