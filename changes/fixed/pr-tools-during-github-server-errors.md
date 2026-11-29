- Agent pull request tools and your own PR actions keep working while GitHub returns server
  errors to background PR sync, instead of failing for minutes with "Thread tool failed. Check
  the PR target, account and current thread".
- When a forge refuses a pull request tool call, the agent now learns why, for example that
  requests are paused and when to retry, or that the account needs reconnecting.
