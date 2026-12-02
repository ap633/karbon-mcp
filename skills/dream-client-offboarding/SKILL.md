---
name: dream-client-offboarding
description: "Offboard a departing Dream client group or single entity end to end, working through Karbon, Ignition, XPM, the ATO portal and Xero in the browser, and documenting every step on the Karbon Offboarding work item by adding a task and a note as each item is approved and done. Use whenever someone says run offboarding, offboard this client, client is leaving, went elsewhere, new accountant has asked for clearance, wind down this group, or opens a Karbon 'Client Offboarding' work item whose task says to run this skill. Also use when only one entity in a group is leaving (company deregistered, trust wound up)."
---

# Client offboarding

One Karbon work item per departure. The work item starts with a single task telling staff to run this skill. The skill then works through the departure one item at a time. For each item it adds a task to the work item, shows the user exactly what it will change, waits for approval, does it, checks it, ticks the task and records a note. When the work item is complete, it is the full record of how the client was offboarded.

Why it works this way: offboarding touches billing, government access and client data across five systems, and several steps cannot be undone (XPM group deletion, ATO and Xero access removal, ending services). Nothing changes without a yes for that specific change, and everything done is written down where the next person will look.

## Tools and access

- **Karbon connector** (`mcp__Karbon__*`): read groups, members, work and custom fields; set contact types; rename groups; set Head Entity; update work status; create notes on the work item.
- **Ignition connector** (`mcp__Ignition__*`): groups, clients, agreed services, invoices, WIP, proposals; end services; draft invoices; archive clients.
- **Browser** (Claude in Chrome; load the `chrome-browser` skill first and open tabs with the `work-tabs` skill): Karbon UI to add and tick tasks on the work item, XPM, ATO portal, Xero, and Ignition for anything the connector can't do (archiving a client group).
- Karbon's API cannot add tasks to a work item, so tasks are always added in the Karbon UI. Notes go through the connector because the read-back confirms them.

Never enter credentials. If a tab shows a login page (ATO uses myID), stop and ask the user to log in.

## Ground rules

1. **One approval per change.** Show the exact before → after for that step and wait for a clear yes. Approval for one step does not carry to the next. "Do the rest" is fine if the user says it, but still show each change as you make it.
2. **Order matters. Fees come first.** Never end services or archive anything before the final-billing step is resolved, or WIP becomes unbillable.
3. **Draft, don't send.** Client emails, clearance replies and invoices are created as drafts for the user to send unless they explicitly say "send it".
4. **Check after every write.** Re-read the record (connector read-back, or reload the page and read it). If it didn't stick, say so. Don't tick the task.
5. **Skipped is still documented.** If an item doesn't apply (no Xero file, no open work), add the task, tick it, and record "Not required – <reason>". The work item should show the item was considered.
6. **Head Entity is never set to false.** It is either true or blank.
7. If anything looks wrong (an unexpected unpaid invoice, a member that shouldn't be in the group, a lodgment due), stop and raise it before carrying on.

## Step 0: Set up

1. **Find the work item.** The user gives a link or a client name. If it's a name, use `list_work` with `contains(Title,'Offboarding')` and the `ClientKey`. Confirm the work item key, its client (group or entity) and the assignee.
2. **Open the tabs** using `work-tabs`: Karbon, XPM, ATO portal, plus Xero (https://go.xero.com) and Ignition (https://go.ignitionapp.com). Report anything that needs a login.
3. **Decide the scope**:
   - **Whole group**: the work item's client is a Karbon client group, and everyone is leaving.
   - **Single entity**: the work item's client is one contact or organisation, and the rest of the group stays.
   Confirm the scope with the user in one line before going further.
4. **Gather the facts.** Read only; no writes. See `references/steps.md` → "Fact-find" for the calls. Collect:
   - Karbon: group members, contact types, Head Entity, open work items
   - Ignition: matching group and Primary Client, agreed services (enabled and upcoming), unpaid invoices, unbilled WIP, open proposals
   - Departure details from the user if not known: leaving date, reason (Went Elsewhere / Let go / Deregistered), new accountant's name and email, and whether a clearance request has arrived
5. **Show the plan.** Present a short table of the steps below, marking each as To do, Not required (with reason) or Needs info. Ask the user to approve the plan. This approval is for the order and scope only; each step still gets its own approval.
6. Post a note on the work item, subject `Offboarding – plan`, containing the plan table, the scope and the departure details.

## Steps

Do them in this order. The details for each step (what to check, which tool or screen, what to record) are in `references/steps.md`. Read the section for a step just before doing it.

| # | Task title added to the work item | System |
|---|---|---|
| 1 | Final fees: unpaid invoices and WIP | Ignition |
| 2 | Open proposals and work cancelled | Ignition, Karbon |
| 3 | Departure confirmation to client | Karbon / Outlook draft |
| 4 | Professional clearance to new accountant | Email draft |
| 5 | ATO portal: client removed from agent list | ATO portal (browser) |
| 6 | Xero: Dream access removed and subscription billing sorted | Xero (browser) |
| 7 | Ignition: services ended, clients and group archived | Ignition |
| 8 | XPM: clients archived, empty group deleted | XPM (browser) |
| 9 | Karbon: contact types, group rename, Head Entity | Karbon |
| 10 | Offboarding complete: summary | Karbon |

For a **single entity**, steps 3–8 apply to that entity only. In step 7 and step 9 the group is not archived or renamed. Instead, the entity is removed from the group, and if it was the head entity the head moves to another member (see `references/steps.md` → "Moving the head entity").

## The per-step loop

For every step:

1. **Add the task** in the Karbon UI. Open the work item, add a task with the title from the table, and confirm it appears. (How-to: `references/karbon-ui.md`.)
2. **Check and propose.** Read the current state and show the user exactly what you'll change: record names, before → after, and anything irreversible flagged as **cannot be undone**.
3. **Wait for approval.** If the user says no or changes the plan, follow their version and record it.
4. **Do it, then check it** (rule 4).
5. **Tick the task** in the Karbon UI.
6. **Record a note** on the work item with `create_note` (`entityType: WorkItem`, the user as `authorEmail`):
   - Subject: `Offboarding – <task title>`
   - Body (HTML), always these lines:
     - **Done:** what changed, record by record, before → after
     - **Where:** system and record links or keys
     - **Approved by:** the user's name, and when
     - **Checked:** how it was confirmed (read-back / page reload)
     - **Not done / follow-up:** anything left, with who and by when
     - `Run by Claude via connector/browser <date>`
   For a step that wasn't needed, the body is `Not required – <reason>` plus the run line.

Then give the user a one-line update ("Step 3 done – draft email saved in Karbon, not sent") and move on.

## Finishing

Step 10: post a summary note listing each step's outcome and every open follow-up, with the person responsible and the date. Ask before setting the work item status to Completed. If follow-ups remain (for example, waiting on the client to accept a Xero subscription transfer), suggest leaving it In Progress or Waiting instead.

## When things go wrong

- **A browser tab fails or logs out partway through:** stop, say which step you're on, and wait. The ticked tasks and notes show exactly where you are, so a fresh session can pick up from the first unticked task.
- **Picking up a partly finished offboarding:** read the work item's tasks and notes first, and continue from the first unticked task. Don't redo finished steps.
- **The connector refuses a change** (for example, Ignition won't archive a client with an active service): report the reason, fix the blocker as its own approved change, then retry.
