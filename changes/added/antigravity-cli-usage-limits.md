- Antigravity shows its 5-hour and weekly limits again, on by default for Google-account
  instances. F5 runs the CLI's own `/usage` command for them, which Antigravity's terms now allow,
  and still never calls Google's quota APIs directly. Turn off **Read limits with the Antigravity
  CLI** in Settings → Providers to stop it. An "off" saved by an earlier beta is reset once.
- When an Antigravity turn stops on an exhausted quota, the Limits card says so and shows when the
  quota resets. The card also no longer claims the installed Antigravity version can't report
  limits.
