# F5 Phone access

The iPhone companion uses iOS 17 or later. Agents, projects, and files stay on the F5 host. Closing the app or losing the connection leaves turns running on the host.

The iPhone app has four tabs: **Inbox**, **Conversations**, **Workflows** (when the host runs workflows), and **Settings**. It supports pairing, live conversations, approvals, questions, replies with photos, the turn queue, change review, and APNs notifications. It follows the system light or dark appearance, or the one chosen in **Settings → Appearance**. Features marked as needing a newer host appear once the host supports them.

## Pair a phone

1. Connect the F5 host and iPhone to the same Tailscale network. For a Linux VM profile, connect the VM itself.
2. Open **Settings → Phone access** from F5 desktop or the web UI served by the host. Turn on **Allow paired phones**. If F5 found Tailscale without its CLI, confirm the detected address against Tailscale.
3. Choose **Pair a phone**. Open F5 on the phone and scan the QR code, or enter the displayed origin and ten-character code. Check the address on the confirmation sheet. Each code expires after five minutes and works once.
4. Allow local-network access if iOS asks. Open **Inbox** to see pending approvals and questions, including requests that arrived before pairing. Open a conversation to follow the agent or respond to a supported request.

Phone access binds to the Tailscale interface and starts with port 37730. F5 saves the selected port for the profile. Keep Tailscale connected on the phone before pairing or reconnecting. Use MagicDNS when available and use the numeric origin shown for the host while Tailscale is active. If iOS denies local-network access, allow it in iOS Settings before retrying.

To use more than one host, choose **Settings → Add host** and pair it the same way. The phone keeps up to five hosts and connects to one at a time. Tap a host in **Settings → Hosts** to switch. Notifications arrive from every paired host, and tapping one switches to its host. Each host keeps its own drafts and offline copy.

Turn Phone access off to disconnect phones temporarily. Choose **Revoke** beside a paired device to invalidate its token and force it to pair again. **Forget server** on the phone deletes its local credentials. A restored host profile receives a fresh identity and requires new pairing. Upload the APNs private key again to resume notifications after a restore.

**Inbox** sorts conversations into **Needs you**, **Running**, **Ready for review**, and **Recent**. Swipe a row left, or long-press it, to settle, snooze, or archive it. **Conversations** groups every conversation by project, with search and Active, Settled, Snoozed, and Archived filters. The phone tracks unread completions using visits on this device.

Use **New conversation** to send a first message in an existing project checkout. Pick the project, choose **Plan** or **Build**, and review the model and access mode from the host before sending. With a host that supports it, choose **Add photo** to include photos in the first message.

The phone keeps a copy of the last 20 conversations it showed, so it opens instantly and stays readable offline. Actions wait for the connection. The copy is excluded from backups, protected by iOS Data Protection, and deleted when you forget the host or the host revokes the phone.

## Reply from the phone

Open an existing conversation and write a reply. The app saves the draft on your phone. While a turn runs, the send button queues the reply at the end of the host queue; long-press it to choose **Steer now** when the running provider session supports it. With an empty composer the button becomes **Stop turn**, which targets the turn shown on the phone. A paused host queue stays paused. Pending approvals and questions stay pinned above the composer.

The header shows the model, **Plan** or **Build**, and the access mode. With a host that supports it, tap them to change the conversation's settings; raising access asks for Face ID. The **⋯** menu opens the turn queue, where you can edit, reorder, send now, or cancel queued turns and pause the queue, and **Review changes**, which shows the latest turn's or the whole conversation's diff.

If the app loses the send response, it checks the host for the reply when it reconnects. Use **Check outcome** to check again or **Retry send** to retry the saved request.

Choose **+** and then **Take photo** or **Choose photo** to attach an image. Choose **Implement plan** to start a Build turn for the displayed proposal.

## HTML pages on the phone

Pages agents show with `html_render` appear in the conversation between the messages around
them, at their newest version. A page is a still preview; tap it to open it full screen, where
it scrolls and responds to touch. Pages use the app's colors, never reach the network, and
cannot navigate away or open other apps. A page over 8 MiB asks you to open it on the desktop
instead; the phone checks the size before downloading. Cards load once the phone is connected,
and recently shown pages stay cached while you scroll. MCP apps and interactive page features
stay on the desktop; a page whose buttons message the agent says so on its card. This needs a new iPhone build, since it adds a
native web view.

## Widgets, Live Activities, and sharing

- **Widgets:** add the F5 widget to the Home Screen or Lock Screen to see how many conversations need you. The medium size lists the top three. Names appear only when **Show project and conversation names** is on. Notifications keep the count fresh while F5 is closed.
- **Live Activities:** choose **Follow on Lock Screen** from a conversation's **⋯** menu to watch its state, elapsed time, and tool count on the Lock Screen and in the Dynamic Island. Turn on **Settings → Notifications → Follow turns I start on the Lock Screen** to follow every turn you send from the phone. The host updates the activity at most every 10 seconds, alerts you when the turn needs an approval or answer, and ends it when the turn completes.
- **Share to F5:** share text, a link, or photos from another app and pick a recent conversation or project. F5 adds it to that conversation's draft, or the first message of a new one, and never sends it on its own. Photos for a new conversation need a host that supports them. Unused shares expire after 24 hours.

These need push, so Personal Team builds leave them out.

## Security and diagnostics

**Settings → Security** can lock F5 with Face ID on launch and after time in the background, and can ask for Face ID before each approval. Raising a conversation's access always asks.

If the app crashes, it keeps the last 20 reports on the phone without message content. Open **Settings → Crash reports** to share one or send it to the host log.

## Apple setup and TestFlight

Create explicit iOS App IDs for `io.github.lopesfelipe.f5.mobile` and, if needed, `io.github.lopesfelipe.f5.mobile.dev`. Enable Push Notifications on each ID. Create the App Group `group.<bundle ID>` and enable it on the app ID and on three extension IDs: `<bundle ID>.widgets`, `<bundle ID>.notification-service`, and `<bundle ID>.share`. The release workflow's automatic signing creates their profiles. Set `F5_IOS_TEAM_ID` for local signed builds. `F5_IOS_PERSONAL_TEAM=1` builds without push, the time-sensitive entitlement, the App Group, and the extensions. Create an iOS app record for the production bundle ID in App Store Connect and configure automatic signing for the team. The desktop Developer ID certificate is separate.

Set `ASC_TEAM_ID` on the repository’s `testflight` GitHub environment. Add `ASC_KEY_ID`, `ASC_ISSUER_ID`, and the App Store Connect API private key in `ASC_KEY_P8` as environment secrets. Set the variable `ASC_BETA_GROUP_ID` to the internal TestFlight group's ID. Run **Upload iOS build to TestFlight** from the default branch. After App Store Connect processes the build, the workflow adds it to that group. Once the repository variable `F5_TESTFLIGHT_AUTOMATION` is `on`, a 30-minute schedule builds published host betas with iPhone changes automatically. See [TestFlight](../release.md#testflight).

The iOS app declares `ITSAppUsesNonExemptEncryption = false` in its generated Info.plist. Reassess that declaration before shipping a change that adds encryption to the app or its dependencies.

Create an APNs signing key from the same Apple team as the app. In **Settings → Phone access** on the host, enter the team ID, APNs key ID, and bundle ID, then upload the APNs `.p8` file and save. The APNs key is separate from the App Store Connect key. Pair the phone, grant notifications, and choose **Send test notification** beside the device after push registration appears. TestFlight uses production APNs. Self-builders use their own bundle ID and team key. Personal Team builds omit push.

F5 sends generic notification text by default. Push delivery pauses while the host sleeps. **Settings → Threads → Keep the host awake while agents work** helps while a turn is running.

Enable **Show request details and actions on the lock screen** in the iPhone app to deny supported approvals or reply to a single free-text question. Apple Push Notification service carries these request details. The actions require device authentication and open F5 to confirm the request with the host. Approve requests from the conversation where you can review their scope.

## Physical iPhone acceptance

Record the TestFlight build, host version, iOS version, network, and results before opening Milestone 1.

The hosted simulator smoke test uses in-memory credentials in its unsigned fixture build. TestFlight uses the iOS keychain. Relaunch the signed app after pairing to verify it remembers the host.

On the paired iPhone, turn off Wi-Fi and open **Settings → Connection checks → Run connection checks**. The report covers HTTP and WebSocket access, temporary attachment upload and download, gzip shell size, JSON and schema decode, and the first thread-list layout for each saved address. A QR paired with MagicDNS and a numeric fallback checks both. Keep F5 open through the run and share the report from the results screen.

Connection checks authenticate to every saved address. Regular sync tries the primary first and can use the fallback if the primary fails. F5 checks the host's public server ID before sending the device token. This depends on the Tailscale addresses still belonging to the paired host. If an address was reassigned, revoke the device and pair again before running checks.

- Pair by QR over Tailscale. Check HTTP, WebSocket, and attachment access with the MagicDNS and numeric origins. Repeat with local-network permission denied. Record which origins iOS accepts.
- Open a host profile with an approval and a question already pending. Check both appear in **Needs you** before opening the conversation. Approve from the phone and confirm the request resolves on the host.
- Lock the iPhone and trigger a new approval. Record production push latency against the five-second target.
- Leave the socket idle for 90 seconds. On LTE, record gzip shell bytes, decode time, and time to first render for the largest available profile and for a 100-project, 2,000-thread fixture. Add activity paging before rollout if the gzip shell exceeds 1 MB.
- Run the mobile v1 compatibility tests with a changed desktop protocol number. Confirm the same installed build still connects.
- Switch Wi-Fi to cellular during a response, toggle Tailscale, revoke the device, and put the host to sleep. Check reconnection, duplicate-free text, credential removal on revocation, and the offline state.

If iOS App Transport Security rejects every plain HTTP origin, hold rollout and validate a Tailscale HTTPS endpoint before using it with credentials. The phone still needs a verified connection to the same server.

## iPhone reply and conversation acceptance

Use a TestFlight build and host version that both include these features. Check each flow with Codex and Claude where the provider supports it.

- Send a reply to an idle thread and verify that it appears once on the host. For a running turn, try **Queue next** and **Steer now**. Pause the host queue and confirm that sending from the phone leaves it paused.
- Write a draft, close and reopen F5, and check that the text remains. Switch Wi-Fi to cellular during a send and check the receipt and conversation for duplicate messages.
- Attach a photo captured on the phone and a 10 MB HEIC from the photo library. Confirm that the host receives each photo and that image-only replies show an attachment marker on the phone.
- Open a completed proposed plan and choose **Implement plan**. The host should start a Build turn linked to that plan with the same access mode.
- Start a conversation in an existing project. Confirm that it uses the project checkout and that the host starts one turn. Change the project default before sending from a previously opened phone screen and verify that F5 asks you to review the new defaults while keeping the text.
- Test Inbox swipe and long-press actions, command output, light and dark mode, Dynamic Type at the largest accessibility size, and VoiceOver on a long conversation. Check that controls stay enabled through a tool-heavy turn and that dragging the conversation down dismisses the keyboard.
- Launch F5 in airplane mode and check that the cached conversations open read-only. Lock F5 with Face ID and confirm an approval with it.
- With F5 closed, trigger an approval and check that the widget count updates. Follow a turn on the Lock Screen and check the start, approval alert, and end. Share from Safari and Photos into a conversation draft. Check that notifications group by conversation and that the badge matches **Needs you**.
- In Settings, verify that notification toggles persist and lock-screen notifications hide project and conversation names until previews are enabled.
