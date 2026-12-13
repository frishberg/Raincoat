<div align="center">

<img src="docs/icon.png" alt="Raincoat" width="96" height="96">

# Raincoat

<a href="https://addons.mozilla.org/firefox/addon/raincoat/"><img src="https://img.shields.io/amo/v/raincoat?label=version&color=f2b705" alt="Version"></a>
<a href="LICENSE"><img src="https://img.shields.io/github/license/frishberg/Raincoat?color=67ac09" alt="License: MIT"></a>
<a href="https://addons.mozilla.org/firefox/addon/raincoat/"><img src="https://img.shields.io/amo/users/raincoat?label=installs&color=f2b705" alt="Installs"></a>

**Click anything. Stay dry.**
One click and the tab you're on can't open surprise tabs, redirect you, fake a virus warning or push downloads at you.

<a href="https://addons.mozilla.org/firefox/addon/raincoat/"><img src="docs/btn-firefox.svg" alt="Get Raincoat for Firefox" height="54"></a>
<br>

<img src="docs/screenshot.png" width="640" alt="A sketchy movie site with Raincoat on: it closed a new tab, removed a fake popup and stopped a download">

</div>

## What it does

Click the coat in your toolbar (or press `Alt` + `Shift` + `R`) on a sketchy streaming or download site, and that tab is locked down:

- **Surprise new tabs**: ad tabs that open when you click play are closed before they draw.
- **Sneaky redirects**: the page can't send you off to a site you didn't click a link to.
- **Invisible ads**: see-through layers over the player are disarmed, and your click goes where you meant.
- **Fake virus warnings**: "your PC is infected" and "update your player" popups are removed. Real dialogs stay.
- **Surprise downloads**: files you never asked for are stopped, with a "download anyway" if you meant it.
- **Copy-paste hacks**: fake "prove you're human" steps that try to sneak a command onto your clipboard get a full-screen warning.

It watches what a page *does*, not a list of bad sites, so a mirror that went up this morning gets the same treatment. Your other tabs work like normal.

**In case you forget**, a small model trained on nearly 4,000 real sites takes one quick look at each page with the coat off. If a page seems sketchy, a card asks if you want the coat on. Right-click the coat for **Always protect this site** and **Raincoat Weather**, your week of kept-off tricks as a weather report.

## Privacy

Everything runs in your browser, on your computer. The model ships inside the add-on, and Raincoat makes no network requests of its own: no server, no account, no analytics. The weather report is just counters in your browser's own storage, removed when you uninstall. Full [Privacy Policy](https://heyraincoat.com/privacy.html).

## Is it free? What's the catch?

No catch. It's a hobby project I built because I needed it, and it's open source. No account, no ads, no tracking, no money. If you're like so into this that you need to give something to someone, please give it to the [Alzheimer's Association](https://www.alz.org/).

## Building & testing (Firefox, Chrome & Edge)

One shared codebase in `extension/` builds for **Firefox** and **Chromium MV3** (**Google Chrome**, **Microsoft Edge**, Brave, Opera, Arc, Vivaldi):

```bash
node build.mjs
```

This writes unpacked extensions and store-ready zips to `dist/`:

- `dist/firefox/` and `dist/raincoat-firefox.zip` (Firefox Add-ons)
- `dist/chrome/` and `dist/raincoat-chrome-edge.zip` (Chrome Web Store & Microsoft Edge Add-ons)

To run the end-to-end test suites:

```bash
node tests/title.test.mjs
node tests/run.mjs         # Firefox E2E (152 checks)
node tests/run-chrome.mjs  # Chrome / Edge MV3 E2E (19 checks)
```

## License

MIT. See [LICENSE](LICENSE). The movie frame in the screenshot is from [Charge](https://studio.blender.org/films/charge/) (Blender Studio, CC BY 4.0). Made by [Aron Frishberg](https://aronfrishberg.com/).
