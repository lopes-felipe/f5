# Performance settings

Open **Settings → Performance** to see CPU, resident memory, and process counts
for the active F5 profile. The desktop app also shows its Electron processes
across all windows. These are separate measurements.

- Use **Where it goes** to compare server, agents, terminals, and tools.
- Select a thread to open it. Expand **Processes** to see individual processes.
  **Parent exited** identifies an observed job that outlived its original parent.
- Use **Activity** to see Git commands, WebSocket frames, and other backend work.
- Use **Server health** and **Refresh** to inspect slow requests and database statements.
- Use **Pause** to stop live updates and **Download report** to save redacted
  samples. The report stays on your device.
- On Node backends, **Record CPU profile** saves a 10-, 30-, or 60-second
  capture. Use **Reveal** in the desktop app or **Copy path** in the browser.
  Run `f5 perf report` to summarize local resource history.

100% CPU is one core. Resident memory counts shared pages in each process.
Short-lived processes can be missed between samples. Windows currently reports
the backend itself and the desktop app. When F5 cannot list processes, the
coverage line says why, for example that the system refused to run `ps`.

## Resource controls

New agent processes run at lower priority by default. Changes to priority
apply to subsequently started agents. F5 stops eligible idle agent sessions
after 30 minutes by default. A stopped session resumes when you send a message.
Memory-based stopping is off by default and needs descendant measurement.
**Keep resource history** is off by default. It enables background sampling
and writes a local rolling history file. Memory-based stopping also enables
background sampling on supported servers. While background resource collection
is enabled, Home highlights sustained memory pressure or event-loop delays.
Sustained CPU pressure appears in Performance.
