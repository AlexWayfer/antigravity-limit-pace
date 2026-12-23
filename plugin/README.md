# Limit Pace for Antigravity

An Antigravity 2.0 MCP App plugin that displays your model quota pools (**Gemini** and **Claude**, both **7d** weekly and **5h** windows) against an even pace through each active reset window, with linear burn-rate forecasts.

## Surfaces

- **Side Pane (`Aux Pane`)**: Open from the `+` menu in the right-hand auxiliary pane beside any conversation (`Limit Pace`), or ask the agent to open it.
- **Left Sidebar (`Global`)**: Click **Limit Pace** directly in the left sidebar.
- **Inline**: Ask *"How much of my quota is left?"* in chat.

## Settings (`⚙`)

Click `⚙` in the widget header to customize:

- **Gemini / Claude**: `Always`, `When close` (yellow or red only), `Never`
- **Close within, %**: Margin around an even pace (`±%`) where status turns yellow (`0`–`100`, default `0`)
- **Figures**: `Used / pace` (`11% / 26%`), `Deviation` (`-15%`), `Used + deviation` (`11% / 26% · -15%`), or `Used only` (`11% used`)
- **Indicator**: `Bar`, `Ring`, `Both`, or `None`
- **Forecast**: Show/hide `57% at reset` / `Runs out in Xh Ym` (shown once 2% of the window has elapsed)
- **Reset time**: Show/hide `Resets in Xh Ym`
- **Context**: Show/hide live conversation context token meter and manual `/compact` button
- **Compact at, K**: Context token threshold (`0`–`1000`K, default `150`K; `0` disables the threshold)
- **Auto-compact**: Automatically run native `/compact` right after a finished turn crosses `Compact at, K` (default `On`; can also be toggled from the `Auto ~150K` pill on the Context card)
- **Compaction count**: Show/hide how many times the active conversation has been compacted (`Compacted N times`, default `On`, hidden when `0`)

All settings persist locally on disk across conversations and app restarts. Nothing is sent over the network.
