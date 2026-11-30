- Clicking an image in an HTML render opens it in the image viewer with the page's other
  images, so you can step through them.
- Clicking a label inside an HTML render, or a page script that scrolls an element into view,
  no longer scrolls the conversation.
- Videos inside an HTML render can play and go full screen, and Escape always leaves full
  screen in the desktop app.
- Zooming a full-screen HTML render reflows the page to fit instead of enlarging it past the
  edges, and full screen stays at a readable width on wide windows.
- Agents are told to fix pages whose height follows the window through `vb` or `vmax` units,
  signed or exponent values such as `+100vh` or `1e2vh`, or styles a script writes out, instead
  of those pages growing until sizing pauses.
