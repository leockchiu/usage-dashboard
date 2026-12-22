---
name: usage-dashboard
description: >-
  Open the Antigravity quota and usage history dashboard, refresh live model quotas via agy CLI, or run local diagnostics. Use when the user asks about remaining Antigravity quota, reset times, burn rate, or usage history.
---

# Usage Dashboard Skill

When the user invokes `/usage-dashboard` or asks to check their Antigravity quota or usage history:

1. Call the `open_usage_dashboard` tool from the `usage-dashboard_dashboard` MCP server.
   - Pass `{ "refresh": true }` if the user explicitly asks to refresh or check live quota right now; otherwise pass `{}` for an instant cached view (the UI refreshes automatically in the background when stale).
2. If the user asks why quota data is missing or cannot refresh, call `run_diagnostics` and explain the exact next step (for example, installing or updating `agy` CLI to `v1.5.22+` and running `agy login`).
3. Keep the reply concise because the Antigravity App displays the interactive dashboard directly in the side panel or full-page Plugins view.
