- MCP apps keep working after their session goes idle or F5 restarts. The app loads right
  away, and the first tool call you start in it resumes the session in the thread's
  workspace, without sending a message.
- An MCP app whose tool call fails while it waits for you to finish a form still opens, so
  you can complete it.
- MCP apps no longer flash white in dark mode while they load, and a full-screen app's header
  stays clear of the desktop window controls.
- Tool calls made from an open MCP app can return images, up to 8 MiB, instead of failing, and
  app requests with empty values no longer fail.
