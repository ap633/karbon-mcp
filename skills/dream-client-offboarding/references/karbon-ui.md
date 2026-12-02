# Karbon UI: tasks on the work item, and the template

Karbon's API can read work templates and create work items from them, but it cannot create templates or add or tick tasks. Those are done in the Karbon web app through the browser.

## Adding a task to the work item

1. Open the work item: `https://app.karbonhq.com/#/work/<WorkItemKey>`. If that doesn't load, search for the work title in Karbon.
2. On the work item's Tasks area, use **Add task** (it may sit under the existing section created by the template). Type the task title exactly as given in SKILL.md's step table, then press Enter.
3. Add tasks in step order, below the "Run the offboarding skill" task.
4. Read the page back and confirm the task title appears. Take a screenshot if the page text is unclear.

## Ticking a task

Tick the task's checkbox only after the step is done and checked. Reload, then confirm it shows as complete.

If the layout differs from this description, describe what you see to the user, agree where tasks go, and update this file so the next run is smooth.

## One-time setup: the "Client Offboarding" work template

Build it once in the browser, with the user watching, under Karbon Settings → Work Templates → New template:

- **Template name:** Client Offboarding
- **Work type:** whatever the user picks (for example, Admin / Client Management)
- **Work title pattern:** `Offboarding – [Client name]`
- **Description:** "Offboarding for a departing client group or entity. All steps are run and recorded by the dream-client-offboarding skill. Each step is added as a task and documented with a note when done."
- **One section, one task:**
  - Task: `Run the offboarding skill`
  - Task description: "Open Claude in Chrome from a Karbon tab in Claude's tab group and say: *Run offboarding for this work item* (paste the work item link). Claude adds each step as a task, asks for approval before every change, and records a note as each step is done. To pick up a partly finished offboarding, say the same thing. Claude continues from the first unticked task."
- No other tasks, client tasks, or automators.
- Publish the template, then check with `list_work_templates` (filter `Title eq 'Client Offboarding'`) that it exists, and record its `WorkTemplateKey` here.

WorkTemplateKey: _(fill in after setup)_

## Creating an offboarding work item

In the UI from the template, or through the connector: `create_work` with `workTemplateKey`, `clientKey` and `clientType` (`ClientGroup` for a whole group, `Contact` / `Organization` for a single entity), the assignee, and the start date. Then run the skill on it.
