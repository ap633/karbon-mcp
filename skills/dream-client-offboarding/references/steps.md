# Offboarding step details

Read the section for a step just before doing it. "Members" means every entity in scope: the whole group, or the single departing entity.

## Contents
- Fact-find (Step 0)
- 1. Final fees
- 2. Open proposals and work
- 3. Departure confirmation to client
- 4. Professional clearance
- 5. ATO portal
- 6. Xero
- 7. Ignition clean-up
- 8. XPM clean-up
- 9. Karbon clean-up
- Moving the head entity (single-entity departures)
- Matching across systems

---

## Fact-find

Read only. Build one table per member: name | Karbon key | Ignition slug | contact type | Head Entity | open Karbon work | Ignition services | unpaid invoices | WIP.

- **Karbon group and members:** `list_client_group_members` (resolveNames true). Head Entity: `get_custom_field_values` on each member, key `4l1crtF16sqz`.
- **Karbon open work:** `list_work` with `ClientKey eq '<key>'` for each member (statuses Planned, Ready To Start, In Progress, Waiting). Leave the offboarding work item itself out.
- **Ignition group:** `list_client_groups` filtered on the group name, then `get_client_group` for the Primary Client and members. See "Matching across systems".
- **Ignition services:** `list_agreed_services` for each client, states enabled and upcoming.
- **Ignition money:** `list_invoices` for each client (unpaid, overdue, draft); `get_wip_summary` / `list_wip_entries` for unbilled WIP.
- **Ignition proposals:** `list_proposals` filtered on client_slug / client_group_slug, states draft and awaiting_acceptance.

## 1. Final fees

Purpose: settle money before anything stops billing.

- Show unpaid invoices (number, date, amount, overdue days), unbilled WIP and any services mid-cycle.
- Ask the user what to do with each:
  - **Unpaid invoice:** chase, write off, or leave with debtors. Record the decision; don't void anything unless told to.
  - **WIP:** bill it (`create_invoice_draft_from_wip`, draft only) or write it off.
  - **Recurring service mid-period:** is a final pro-rata invoice needed?
- Don't send invoices. Leave them as drafts unless the user says send.
- Done when: every invoice and WIP item has a recorded decision.

## 2. Open proposals and work

- **Ignition proposals** in draft or awaiting acceptance: propose archiving each one (`archive_proposal`).
- **Karbon open work** for members: list each item (title, status, assignee). For each, ask whether to complete it first (for example, a lodgment still due before handover) or close it. Change the status only with approval (`update_work_status`). Flag any lodgment or ATO due date that falls before the leaving date. It may still be Dream's responsibility.
- Done when: no open proposals, and every open work item is either kept deliberately (noted with a reason) or closed.

## 3. Departure confirmation to client

- Draft a short, warm email to the group's main contact: confirm the leaving date, which services end, any final invoice, that the new accountant's clearance request will be answered, and how to get copies of records. Use Dream's tone: friendly, plain, no blame.
- Save it as a draft (Karbon email draft in the browser, or Outlook if that's what the user uses). Show the text in chat for approval before saving. Don't send.
- Not required when the client already confirmed in writing and the user says no email is needed. Record that.

## 4. Professional clearance

- Search Karbon email or Outlook for a clearance request from the new accountant (their name or firm, or "professional clearance", "ethical clearance", "handover").
- If one has arrived: draft a reply in line with APES 110 professional clearance. Confirm whether there is any professional reason not to accept the engagement (usually none), and list the information or documents being provided once client authority is confirmed. Don't attach client files without the user's explicit approval of each file.
- If none has arrived yet: record "Waiting on clearance request" as a follow-up and leave this task unticked, or tick it with a follow-up if the user prefers.
- Check the client's written authority before any client information is released.

## 5. ATO portal

Browser, ATO Online services for agents. The user logs in with myID.

- For each member with a TFN or ABN on Dream's client list, remove the client from Dream's client list. If the new agent has already added them, check whether Dream has already dropped off.
- Read the client's page first and note any lodgments outstanding under Dream's lodgment program. Raise these before removing the client, because removal ends Dream's lodgment program cover for them.
- The portal screens change. On the first run, have the user confirm the exact path, then record it in this section under "Confirmed path" so later runs follow it.
- **Cannot be undone** without the client re-authorising, so it needs explicit approval for each client.
- Record: client, TFN/ABN (last 3 digits only in the note), date removed, outstanding lodgments.

Confirmed path: _(fill in after the first run)_

## 6. Xero

Browser, go.xero.com. Check each member's Xero organisation.

- **Subscription billing:** if Dream pays for the subscription (partner billing), it must move to the client or the new accountant before Dream's access goes. Otherwise the file can be locked. Record who is taking it over and when.
- **Dream's user access:** remove Dream's users from the organisation, or have Dream's advisor user leave it. Don't remove the client's own users. If Dream is the subscriber or the only admin, an admin role has to be transferred first.
- **Cannot be undone** without the client re-inviting Dream.
- Not required when the member has no Xero file, or Dream never had access.

Confirmed path: _(fill in after the first run)_

## 7. Ignition clean-up

Only after Step 1 is resolved.

- **End services:** for each enabled or upcoming agreed service, propose `end_agreed_service`. List service name, client and price. **Ends billing**, so Step 1 must be finished first.
- **Archive clients:** `archive_client` for each member. It fails if any service is still active, so fix that first.
- **Archive the group:** the connector has no group archive. Do it in the browser at go.ignitionapp.com (Clients → Groups → the group → Archive). Confirm by checking that `list_client_groups` without `include_archived` no longer returns it.
- Single entity: end that entity's services and archive that client. Remove it from the group (`check_client_group_member_removal` first; you can't remove the Primary Client, so reassign the Primary first, see "Moving the head entity"). Don't archive the group.

## 8. XPM clean-up

Browser, practicemanager.xero.com. XPM groups hold no data, and they're left empty once their clients are archived.

- Archive each member client in XPM. Check there are no open XPM jobs first, and list any that exist.
- Whole group: once every client is archived, delete the now-empty group. **Cannot be undone**, but nothing is lost because XPM groups hold no data.
- Single entity: archive the client only. The group stays.

Confirmed path: _(fill in after the first run)_

## 9. Karbon clean-up

Last, so the work item and group stay easy to find while the earlier steps run.

- **Contact types:** for each member, set the contact type to the departure reason: `Inactive - Went Elsewhere`, `Let go` or `Deregistered` (`set_contact_type`). Show before → after per member.
- **Group rename (whole group):** `update_client_group` renames the group to `(Left) <current name>`. Don't remove members and don't delete the group: past work and notes stay linked to it, and the sync checks rely on the prefix.
- **Head Entity:** leave as it is for a whole-group departure (it records structure, not status). Single entity: see below.
- The group's other custom fields stay unchanged.

## Moving the head entity (single-entity departures)

Only when the departing entity currently has Head Entity = true.

1. Ask the user which remaining member becomes the head.
2. Ignition: `update_client_group` with `primary_client_slug` set to the new head (it must have a default contact). Then remove the departing entity from the group.
3. Karbon: set Head Entity = true on the new head, then clear it on the departing entity (`value: null`, never false). Then remove the departing entity from the Karbon group (`remove_client_group_member`), unless the user wants it kept there as history.
4. Record the change in the Step 9 note.

## Matching across systems

- Karbon and Ignition group names match exactly ("Surname (First & First) Group"). Match on that first.
- Entities: match on the exact legal name. Where names differ, check the Ignition client's contacts or email against Karbon. Never guess: if a match is uncertain, ask.
- Some clients sit in Ignition under a person's or trading name that differs from the Karbon entity. When a name doesn't match, ask the user rather than guessing. Don't write client names into this skill, because the skill's source is stored in a public repository.
