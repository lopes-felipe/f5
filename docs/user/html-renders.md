# HTML renders

Agents can put a small HTML page in the conversation with `html_render`: a chart, a diagram, a
mockup or an interactive control. You do not need to name the tool. Ask in your own words:

- "Chart monthly signups from `data/signups.csv` and tell me what changed."
- "Compare the bundle sizes of these three builds."
- "Sketch the settings screen with the new toggle."
- "Make a collage of the screenshots in `docs/images`."

When an answer shows a trend or a comparison in data, agents prefer a chart unless you ask
for text only or for an exportable image. The page appears above the agent's reply, and the
reply does not repeat what the page shows.

## Viewing a page

A page sits directly on the thread, in your theme's colors and fonts. Changing the palette,
a custom theme, fonts or light/dark mode restyles pages already in the thread, without
reloading them, so anything you typed into a page stays.

- Hover a page (or focus it) and click **Open full screen** in its top corner. Full screen
  zooms from 50% to 200%, and the page reflows to fit at every level; click the percentage to
  reset. Escape returns to the conversation. Full screen opens its own copy of the page; the
  inline page keeps its state. A page's videos can play and go full screen too; in the
  desktop app, Escape always leaves a video's full screen.
- Click an image to open F5's image viewer with the page's other images, where you can step
  through, copy or download them. Images inside links and buttons are left out, and so are
  remote images unless **Load remote images in chat** is on. The viewer holds up to 200
  images around the one you clicked.
- Links open in your browser, or beside the thread for pull requests, like chat links. The
  app's keyboard shortcuts keep working inside a page.
- Scrolling over a page scrolls the conversation, and scrolling up while a reply streams
  stops following the end, as it does anywhere else in the thread. This holds for pages that
  scroll inside their frame too; use their scrollbar or keyboard, or open them full screen,
  where the wheel scrolls the page.

### Interactive pages

Pages only display unless you turn on **Interactive HTML pages** in Conversation settings. It
is off by default. When it is on, the agent learns that a page can use two calls:

- `f5.sendMessage(text)` sends text as your next message. A page can only ask from a click or
  key press inside it, not right after you clicked elsewhere in F5, and one request can wait
  at a time. F5 shows the exact text and sends it only when you click **Allow**; it waits
  behind a running turn like a message you type.
- `f5.setState(object)` tells the agent what you chose in the page, such as a selected option or a filled form, with your next message.
  - Each page keeps one state of up to 64 KiB. A new call replaces it, and `null` clears it.
  - Saving state only works from a click or key press inside the page, so a script can't put text in front of the agent on its own. Clearing it works anytime.
  - Only the latest value is sent; one the page replaced before it was saved is skipped.
  - While a page is open in full screen, only the full-screen copy can change its state.
  - Pages share the thread's app state budget with MCP apps, using at most half of it. The agent receives each change once, like MCP app state.

Codex, Claude and Pi receive page state. Cursor, Grok and Antigravity do not yet.

- Turning the setting off or on reloads the pages in the thread.
- While the setting is off, stored page state stays behind and no message carries it. A page can still clear it.
- A page doesn't get its stored state back when it reloads.

### Height

A page grows to fit its content, up to 20,000 pixels. A taller page scrolls inside its frame,
and full screen shows all of it (up to 100,000 pixels). A page that is still loading keeps the
height it last had, so the thread does not jump.

Some pages size themselves from their frame, for example with `100vh` or a script that reads
the window height. They would grow every time the frame grows. F5 stops such a page at its
previous height, lets it scroll inside, and shows **Automatic sizing paused**. The page
resumes fitting when its content or the window width changes its height. Click
**Retry sizing** to measure it again. A script that rebuilds the page from the frame height
every time keeps changing it, so that page grows to the 20,000-pixel limit instead.

On the iPhone app, pages appear as cards that open full screen; see
[F5 Phone access](mobile.md#html-pages-on-the-phone).

### Updated pages

An agent can show a new version of a page it showed earlier in the thread instead of adding
another one. The earlier version collapses to one line, "replaced by a newer version", with
**Show newest** to jump to the latest version and **Show this version** to open the old one
in place. Every version stays in the thread's history. State an interactive page told the
agent goes away with the version it came from.

## Limits

`html_render` accepts up to 512 KiB of HTML and a title up to 80 characters. Absolute local
image paths are inlined only from the thread's project, worktree or attachment folders; a
scratch thread uses its own scratch folder and the attachments folder, never its siblings'.
Images must be at most 10 MiB each,
and the prepared page must fit within 25 MiB. F5 rejects pages that use units that follow the
viewport height (`vh`, `svh`, `lvh`, `dvh`, `vb`, `vmax`) in their styles, including style
blocks and `style` attributes that a script spells out as literal markup in its source. Styles
a script assembles at runtime, such as `element.style.height = "100vh"`, `setAttribute` or
markup built by joining strings, are not checked. `vmin` and `vw` are fine. When a page is rejected, or an image path cannot
be read, the agent gets a message that names the problem and fixes the page.

Remote HTTPS images, videos and scripts load only when **Load remote images in chat** is on in
Conversation settings; it is off by default because any remote request a page makes can carry
data out. `html_preview` screenshots never load remote content.

Pages use your configured font names, but fonts F5 itself bundles, such as Inter and
JetBrains Mono, are not available inside a page. A page falls back to that font when it is
installed on your computer, and otherwise to a system font.

Each page runs in a sandbox with an opaque origin. It cannot read the parent application,
its cookies or Node.js. The desktop app also stops a page from navigating its frame away,
for example with a script or a meta refresh, so a page cannot send its contents out that
way. When F5 is open in a regular browser, that navigation cannot be blocked. Pages share the
generated attachment budget with tool screenshots: 200 attachments and 64 MiB per thread.
Deleting the thread also reclaims its pages.

## MCP apps

An app stays in the thread after its session goes idle or F5 restarts.

- **Reconnecting:** the app shows **Not connected** until you use it.
  - The first tool call you start in the app (a click or key press inside it) resumes the session in the thread's own workspace, without sending a message.
  - Calls the app makes on its own while loading, and resource reads, never start a session.
  - A thread with no session at all needs a message.
- **After a handoff:** an app captured under another provider stays visible but cannot run, even when the new provider can also run apps.
- **Failed calls:** a tool call that fails while asking you to finish in a form still opens its app. The tool row and result stay beside the app.
- **Images:** tool calls made from an open app can return up to 8 MiB, so apps that return images get them. The call that first opens an app must still fit its smaller start-up payload.

An app's tool call that can change something asks you first, showing the exact arguments.

- **Allow** approves that one call. It gets a token from the server that binds the arguments you saw to one call within 60 seconds. Changed arguments, a new session or a reused token are refused.
- **Allow for this session** stops asking for that tool in that app, with any arguments, until the agent's session restarts or changes.
- **Retries:** F5 keeps a receipt for each such call for a day, with the call's status but never its result. A request retried with the same operation id never runs the tool again; it says the call already ran, is still running, or did not complete.
  - The receipt only helps when a request is retried with the same id. When an app retries on its own, that is a new call.
  - Read-only tools keep no receipt.

An app can tell the agent what it shows, such as a selection or a filter. Your next message carries that state once. Later messages repeat it only:

- after the state changes;
- in a new agent conversation, or after a handoff to another provider;
- after the thread is compacted (including Codex's and Claude's own compaction) or rewound.

When state the agent received goes away, the next message says so once: an app clears its state, a page clears its state or is replaced by a newer version, a rewind removes the page, or you turn interactive pages off. State from pages that were replaced or rewound away also stops counting toward the thread's limits.

A Claude slash command does not carry the state, so the next ordinary message does. State an app set before you cleared the conversation's context stays behind with that context. It no longer counts toward the thread's app state limit.

MCP apps can request full screen only after you click or tap inside the app. On web and
desktop, input elsewhere in F5 starts a five-second cooldown; if an app tap falls within
that cooldown, tap again after it ends. Use **Return to conversation** or Escape to exit.
Apps cannot reopen full screen automatically after you exit.

## Previews

Before publishing, agents check a page with `html_preview`. A connected F5 desktop renders it
offscreen with your palette and the requested light or dark mode, and returns a PNG, the page
height, console output, any image paths it could not read, and a note when the page is taller
than the inline limit. Previews use the bundled desktop browser and have a 15-second deadline.
Without a connected desktop, for example when F5 runs only in a browser, the preview reports
that it is unavailable and `html_render` still works.

F5 supplies these tools to ordinary Codex, Claude and Pi sessions, and to ACP agents that
advertise HTTP MCP support. OpenCode and Muse keep their existing tool configuration.
