# Governance decisions

*Status: v1, 2026-12-22. The model the collector implements for
`exception-request` events. The extension only emits the appeal; it never
receives a decision.*

## What this is

The event stream records what happened. A **decision** records what the
organization concluded about it: this tool is approved, that exception is
granted, this flag was a false positive, revisit it on a date.

Decisions are deliberately not part of the registry and not part of the
extension. The registry answers *what is this AI tool and how do I detect
it*; the decision answers *what did we decide*. Shipping decisions to the
agent would put governance data where no detector reads it, and would give a
monitored user's browser a copy of the organization's positions.

## The three states

Start with three. `restricted`, `deprecated` and `exception approved` are all
defensible names, but none is needed to find out whether the model is useful.

| State | Meaning |
|---|---|
| `approved` | The organization sanctioned this use. Requires a review date. |
| `not_approved` | The organization refused it. A review date is optional. |
| `reviewing` | Under consideration, or an approval that has expired. |

Each record also carries:

| Field | Required | Notes |
|---|---|---|
| `subject` | yes | What the decision is about: a tool id, a site, a class, or one contested event. |
| `status` | yes | One of the three above. |
| `review_due` | **on `approved`** | `YYYY-MM-DD`. Strongly expected on `reviewing`. |
| `owner` | no | A team or a person. Not resolved against anything. |
| `reason` | no | Free text. Stored with the decision, never in an event. |
| `decided_by`, `decided_at` | yes | From the authenticated session, not from the request body. |
| `policy_ref` | no | The managed or remote policy change that enforces it, if any. |

`review_due` is required on an approval and not on a refusal because that is
where the risk is: an approval with no expiry outlives the person who made it
and the reason it was made. A decision not to use something does not rot in
the same way.

*Identity note:* the reference collector authenticates operators with one
admin token, not per-user accounts, so `decided_by` is a caller-supplied
display name there. A portal with real sessions must stamp its own value and
ignore the request body.

## Expiry is derived, never stored

An approval past `review_due` **reports** as `reviewing`, with the previous
decision and reason shown alongside:

```
Claude
REVIEWING
approval expired 12 days ago
was approved
```

The stored record is not rewritten. A clock ticking over is not a decision,
and the history must keep saying what a human decided, and when. Evaluation
happens when the record is read; there is no job to run and no window in
which the stored value is right and the display is stale.

The same rule applies to detection sources: a collector that has stopped
reporting is not evidence that a machine is clean, and an approval nobody has
revisited is not evidence that a tool is safe. It is evidence that nobody
looked.

## Approval is not safety

**A decision never changes detection severity or the policy action.**

- A personal account on an approved tool is still a `warn`.
- A block stays a block while the decision is `approved`.
- `approved` does not silence an alert, and `not_approved` does not create
  one.

Enforcement comes from policy (`defaultAction`, `perSite`, `perClass`,
`uploadAction`), and policy is composed in the agent under the floor rules in
`docs/POLICY.md`. A decision that is meant to change enforcement must result
in a policy change, recorded as `policy_ref`. Otherwise the register quietly
becomes a second, unaudited policy engine.

## Exception requests

`type: "exception-request"` is one employee click on the warning's "Report a
false positive" link. It carries the contested action, the classes and bytes
of the flagged submission, and a `relatedEventId` pointing at the event it
contests. It carries no free text, by construction, and its `action` is
context (what was contested), not proof that the submission was blocked.

The lifecycle:

1. **Open.** The event arrives. It is excluded from enforcement aggregates
   (blocked totals, alerting) and exported at informational severity; it is
   never dropped.
2. **Acknowledged.** A person has seen it. Optionally assigns an owner.
3. **Decided.** One of:
   - *Accepted*: a `perSite`/`perClass` exception (or a detector fix) is
     pushed through managed or remote policy, with `review_due` and
     `policy_ref`.
   - *Rejected*: the flag stands; the reason is recorded on the decision, not
     sent back to the employee's browser.
4. **Expired.** The approval's review date passes; the derived status turns
   `reviewing` and the queue shows it again.

A decision is about the *pattern*, not only the one event: one accepted
appeal usually changes policy for a site or a class, and the decision record
should name the policy change so later events can be read against it.

## Storage sketch (classic mode)

Managed deployments keep this in the collector's state database. A
file-based deployment can keep the same shape in one YAML/JSON document:

```json
{
  "version": 1,
  "decisions": [
    {
      "id": "dec-2026-0012",
      "subject": { "kind": "class", "class": "pan", "site": "chatgpt.com" },
      "status": "approved",
      "owner": "Security",
      "review_due": "2027-06-30",
      "reason": "Business PANs are expected in this workflow; blocked only on upload.",
      "policy_ref": "managed:perSite.chatgpt.com=warn",
      "decided_by": "priya.sharma",
      "decided_at": "2026-12-22T09:00:00Z"
    }
  ]
}
```

## Anti-patterns

- **Five states before three work.** Every extra state is a workflow nobody
  implemented.
- **Storing the derived expiry.** It rewrites history and loses what was
  decided.
- **Treating `approved` as `safe`.** It is a position, not a measurement.
- **Deciding in the agent.** The extension neither reads nor stores
  decisions; it stays a detector with a policy input.
- **Free text from the employee in the event.** Appeals are metadata only;
  the conversation happens through policy, not a prompt field.
- **Silent expiry.** An expired approval must be visible, or it is an
  indefinite one with extra steps.

---

Maintained by [SafeRouter](https://saferouter.in).
