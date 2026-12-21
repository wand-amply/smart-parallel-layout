# Smart Parallel Layout & Auto Sidebar

An Obsidian plugin that expands sidebars and opens temporary parallel views when you hover the edges of the active note.

Desktop only. Requires Obsidian 1.13.0 or later.

## Functions

- Hovering the left or right edge of the active note triggers an action for that side.
- Each edge can be set independently to:
  - **Sidebar** — expand that side's sidebar.
  - **Parallel split** — open a temporary split of the same note on that side.
  - **None** — do nothing.
- A sidebar on an edge set to Sidebar collapses automatically when the pointer moves away from it, however it was opened.
- The temporary parallel split shows the same note in the opposite mode: Reading view opens a Source view beside it, and Source / Live Preview opens a Reading view beside it.
- The parallel split opens at the same scroll position as the original note, is linked to it, and takes focus.
- The temporary split closes automatically after the pointer returns to the original pane.
- Hover actions pause while a modal, menu, suggestion list, prompt, or popover is open, and while a mouse button is held down.
- Settings:
  - Left edge hover behavior (default: Left sidebar)
  - Right edge hover behavior (default: Parallel split)
  - Edge trigger width, 4–40 px (default: 12)
  - Trigger delay, 0–2000 ms (default: 0)
  - Close delay for the temporary split, 0–3000 ms (default: 300)

## Note

The code in this plugin is AI-generated.
