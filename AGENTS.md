# AGENTS.md

## Cursor Cloud specific instructions

### What this project is
Auto Page Translator is a **static Manifest V3 Chrome extension** written in plain
JavaScript/HTML/CSS. There is **no package manager, no build step, no bundler, and no
automated test suite**. Source layout: `manifest.json`, `src/` (service worker
`background.js` + content script `content.js`), `popup/`, `options/`, `icons/`
(pre-generated PNGs), and `tools/generate-icons.ps1` (Windows-only icon generator, not
needed to run the extension). See `README.md` for the feature overview.

There are no dependencies to install, so the environment update script is a no-op. Node
(`node`) and Google Chrome (`google-chrome`, currently v148) are already present.

### Lint / "build" (no dedicated tooling exists)
Use Node's syntax checker as a lightweight lint/compile gate:

```
node --check src/background.js
node --check src/content.js
node --check popup/popup.js
node --check options/options.js
```

Also sanity-check that `manifest.json` is valid JSON and its referenced files exist.

### Running the extension
`--load-extension` is **ignored by branded Google Chrome** ("--load-extension is not
allowed in Google Chrome"), so the CLI flag cannot be used here. Load the extension one
of two ways:

- Manual (matches `README.md`): open `chrome://extensions`, enable **Developer mode**,
  click **Load unpacked**, and select the repo root.
- Automated: launch Chrome with `--remote-debugging-pipe --enable-unsafe-extension-debugging`
  and call the CDP command `Extensions.loadUnpacked` with `{ "path": "/workspace" }`.
  This is only exposed over the **pipe** transport (fd 3/4), not the `--remote-debugging-port`
  websocket.

### Testing the translation flow (non-obvious gotchas)
- Content scripts match `<all_urls>`, which covers `http`/`https` but **not** `file://`
  pages unless "Allow access to file URLs" is enabled. Serve test pages over HTTP
  (e.g. `python3 -m http.server`) rather than opening local files.
- Translation uses Chrome's built-in on-device `Translator` web API. In a fresh VM its
  `Translator.availability({sourceLanguage:'zh',targetLanguage:'en'})` reports
  `downloadable`, and the first `Translator.create(...)` **requires a user gesture** and
  may throw a transient `NotSupportedError` (retry once or twice). After one successful
  gesture-driven create the model becomes `available` for the rest of that browser
  session, and the extension's content script (which has no page gesture) then translates
  fine. The downloaded model does **not** reliably persist across Chrome restarts, so it
  usually needs re-priming per session.
- Chrome's own built-in translate can auto-translate a Chinese page and be mistaken for
  the extension. When verifying the extension specifically, launch Chrome with
  `--disable-features=Translate,TranslateUI` (this disables the browser's translate UI but
  leaves the `Translator` API working) and use a fresh user-data-dir.
- Default rule after install is `cloud.oppoer.me`; add a rule that matches your test URL
  (e.g. `localhost`) via the popup or `chrome.storage.local.set({rules:['localhost']})`
  to trigger auto-translation. The Options page (`options/options.html#logs`) shows a live
  log stream (rule, translation, badge, lifecycle events) useful for verification.
