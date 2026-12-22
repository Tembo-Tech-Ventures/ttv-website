# SAM agent grants: scheduled agents reach one production API without a stored secret

The feedback-triage agent used to call the admin feedback API with a long-lived personal access
token (`TTV_FEEDBACK_TOKEN`) stored as a SAM secret. Each rotation meant copying a secret by hand,
and from 2026-11-30 the stored value matched no live token for four weekly runs in a row. Every
request got a 302 to `/auth/login`, so nothing in the CLI said which part had broken.

A SAM agent grant removes the stored secret. Every run, SAM signs a short-lived OIDC token for one
audience. The site checks the token, spends it, and returns a grant that works for the rest of that
one command, on one purpose's routes, and on nothing else. No user, session or persona is created.

## Design

1. **The SAM token.** The agent runs its command through `exec_with_secrets` with
   `oidc: { audience: "<site origin>/feedback-triage" }`, so SAM injects `SAM_OIDC_TOKEN`: an RS256
   JWT signed with SAM's key, about five minutes long. `src/lib/sam-oidc/oidc.ts` verifies it. That
   is the same verifier the staging persona login uses. It checks the signature against SAM's
   published key set (fixed issuer and key-set URL), RS256 only, the exact audience, expiry, a
   lifetime of ten minutes at most, `type: workload-identity`, and a subject that names the same
   project and user as the claims.
2. **Who may use it.** `config.ts` reads three Worker variables, and all three must be set:
   `SAM_FEEDBACK_TRIAGE_PROJECT_ID`, `SAM_FEEDBACK_TRIAGE_USER_IDS` and
   `SAM_FEEDBACK_TRIAGE_PROFILE_IDS`. A token passes only if its project is the configured one, its
   user is listed and its agent profile is listed. The profile is signed too (`agent_profile_id`,
   and the subject's `:profile:<id>`), and the two must agree. This matters because every TTV agent
   runs as the project owner's SAM user. Without the profile check, any TTV agent session
   (implementer, monitor, planner) could ask SAM for this audience and act as feedback staff. With
   it, only sessions on the TTV Feedback Triage profile can. That limits the session, not who
   starts it: see "What is left" below. Unlike the staging persona login, this check runs in any
   deployment where the variables are set, production included.
3. **The exchange.** `POST /api/sam-agent/grant` with `Authorization: Bearer <SAM_OIDC_TOKEN>`:
   - Spends the token. `sam_agent_grant.jti` is unique, so a second use of the same token is a 401.
   - Allows about 240 grants an hour per SAM user and purpose (a backstop: counted before the
     insert, so a burst can pass it by a few).
   - Returns `ttv_sag_<64 hex>`. Only its SHA-256 hash is stored.
   - The grant expires when the SAM token does (never later, and ten minutes at most).
4. **Using the grant.** Middleware handles a `Bearer ttv_sag_…` request on its own path, before
   cookies, personal access tokens and every user-based guard:
   - **A grant that doesn't authenticate** is a 401 JSON error, never a redirect to sign-in. It
     doesn't fall back to a cookie either. A grant fails when it is unknown, expired, revoked or
     malformed, or when its SAM project, user or profile is no longer configured; the
     configuration is checked again on every request.
   - **The route must be one the purpose allows** (`routes.ts`), with an allowed method. Anything
     else is a 403.
   - **Admin writes** keep the existing same-origin rule: no `Origin` header, or a matching one.
   - **`locals.samAgent`** carries the grant (id, purpose, scopes, SAM task). `locals.user`,
     `locals.session` and `locals.isAdmin` stay empty.
   - **Each authenticated request** counts against the grant (`useCount`, `lastUsedAt`).
5. **The routes decide for themselves.** The feedback API calls `feedbackStaff(locals, "read" |
   "write")` (`src/lib/feedback/staff.ts`). It accepts an admin user, or a grant whose scopes
   cover the access asked for. A note an agent changes records the grant in
   `feedback.handledByAgentGrantId`, and its `handledById` is cleared. The admin page shows the
   change as made by the feedback-triage agent and names its SAM task.
6. **Ending early.** `DELETE /api/sam-agent/grant` with the grant revokes it. `scripts/feedback.mjs`
   does this when each command finishes.

### The feedback-triage purpose

| Method | Route |
|---|---|
| GET | `/api/admin/feedback` |
| GET, PATCH | `/api/admin/feedback/{id}` |
| GET, POST | `/api/admin/feedback/themes` |
| GET, PATCH | `/api/admin/feedback/themes/{id}` |
| GET | `/api/feedback/attachments/{id}` |
| DELETE | `/api/sam-agent/grant` (revoke itself) |

Scopes: `admin:read`, `admin:write`. They name what the grant may do on those routes and nothing
more. The route list is the boundary.

## Threat model: what a valid token for this audience gets

A holder of a valid SAM token for `https://tembotechventures.com/feedback-triage` from an
allowed project, user and profile can, for about five minutes:

- read every feedback note: its text, page URL, browser context and screenshots, and the
  submitter's id and name (never their email);
- change a note: status, the reply the student sees, the staff note, the link to the fix, its theme
  and the sensitive flag;
- create and change themes. Shipping or declining a theme closes its open notes with a message every
  student on it reads.

That is the triage agent's job, and nothing more. The personal access token it replaces was broader:
it acted as its owner on every admin page and API.

It cannot:

- reach any other admin page or API, `/api/mcp`, a dashboard page or any member data;
- sign in, create a session, act as a user or persona, or manage tokens;
- extend itself, or mint another grant. A new grant needs a new SAM token, and each SAM token
  works once.

| Threat | Answer |
|---|---|
| A session on any other SAM project, user or agent profile, including every other TTV agent profile | 403 at the exchange: not on the allow-list |
| A token for another site or purpose (staging's persona login, `https://tembotechventures.com` itself, `…/other`) | 401: the audience must match exactly. The persona login's audience is the bare origin, so neither accepts the other's token |
| Replaying a captured SAM token | 401: its `jti` is already spent |
| Replaying a captured grant | Works only until the SAM token's expiry (about five minutes), only on the routes above, and not at all once the CLI has revoked it. It lives only in the CLI's memory |
| Forged or altered token, `alg: none`/HS256, a key the token points at | 401: RS256 only, against SAM's fixed key set |
| A runaway agent loop | About 240 grants an hour per SAM user; every grant and use is recorded |
| A session holding the old personal access token, refused a grant | The CLI falls back to the token only when grants are unavailable (a 404 or an unreachable site), never after a 401, 403 or 429 |
| Cross-site request forgery | The grant is a header, never a cookie. Admin writes still refuse a foreign `Origin` |
| SAM itself compromised (its signing key) | Out of scope: the same trust as any SAM secret today. The allow-list still limits the damage to feedback |

What is left: the allow-list pins the SAM session's profile, not who started that session. Any
person or agent in the TTV SAM project who can start a task on the Feedback Triage profile with
their own instructions can get a grant. SAM's `dispatch_task` takes a profile and a free-form
brief, so that includes another agent, for example one steered by a prompt injection. So does
anyone who can edit that profile. Such a session could read every note and screenshot. It could
also ship or decline a theme, which sends its message to every student on it.

That is still far less than the personal access token it replaces, which acted as its owner on
every admin page and API. Every grant row records the SAM task, workspace, sessions and
`samTriggeredBy` (SAM's `triggered_by`, such as `cron` for a scheduled run), so a grant from an
unexpected task shows up in the audit query below. If SAM documents a claim that marks scheduled
runs, the allow-list can require it.

## Audit trail

`sam_agent_grant` keeps one row per exchange, with no foreign keys, so the rows outlive everything
else. Each row holds:

- the purpose, the spent `jti` and the grant's hash;
- the SAM project, user, profile and subject;
- the task, workspace, agent session and chat, and how SAM started the session (`samTriggeredBy`);
- the scopes;
- when the token was issued, when the grant was made, when it expires, when it was revoked;
- `useCount` and `lastUsedAt`.

A note an agent changed points at its grant through `feedback.handledByAgentGrantId`.

```sql
SELECT createdAt, samTaskId, samTriggeredBy, samProfileId, useCount, lastUsedAt, revokedAt
FROM sam_agent_grant WHERE purpose = 'feedback-triage' ORDER BY createdAt DESC LIMIT 20;
```

## Turning it on (owner)

In GitHub, Settings → Environments → `production` → Variables, set:

- `SAM_FEEDBACK_TRIAGE_PROJECT_ID`: the SAM project (TTV is `01KK26ZXDF2067T5592MBP4013`).
- `SAM_FEEDBACK_TRIAGE_USER_IDS`: comma-separated SAM user ids. A token's `user_id` is the person
  who owns the SAM session the agent runs in.
- `SAM_FEEDBACK_TRIAGE_PROFILE_IDS`: comma-separated SAM agent profile ids. TTV Feedback Triage is
  `01M5FFK2TEAN3DWR21V4DTKQ2H`.

None of them is a secret. Turning it on also needs a deploy: the next merge to `main` deploys
production. Staging takes the same variables from its own environment. Agent previews never get
them: the workflow passes them only to environments not named `agent-*`, and the deploy script
refuses them there too. With any of the three missing, `/api/sam-agent/grant` is a 404. Setting
only some of them fails the deploy before anything changes.

**To turn it off** at once, remove a variable (or a user or profile id) and redeploy. Live grants
stop working on their next request. To end one grant, set its `revokedAt`.

## Using it (agents)

```
exec_with_secrets
  secretNames: []
  oidc: { audience: "https://tembotechventures.com/feedback-triage" }
  cwd: <repo>/web
  command: node scripts/feedback.mjs list --untriaged
```

Each `exec_with_secrets` call gets a new SAM token, and each CLI command:

1. exchanges that token once;
2. runs the command with the grant;
3. revokes the grant.

So run one command per `exec_with_secrets` call. `TTV_BASE_URL` (default production) must be the
site the audience names. For staging, use
`https://staging.tembotechventures.com/feedback-triage`.

**While the personal access token is still the fallback**, also pass
`secretNames: ["TTV_FEEDBACK_TOKEN"]`. The CLI tries the SAM grant first. If grants are
unavailable (a 404 because the variables aren't set yet, or the site can't be reached), it says
why on stderr and uses the personal access token instead. A refusal (401, 403 or 429) is final,
so the token never helps a session around the allow-list.

## Retiring the personal access token

Once one scheduled triage run has worked on the grant alone, the triage skill drops
`TTV_FEEDBACK_TOKEN` from `secretNames`. To confirm that run:

- `sam_agent_grant` has rows for the triage profile;
- the run's notes carry `handledByAgentGrantId`;
- stderr shows no fallback.

Then the owner revokes the token at `/admin/personal-access-tokens` and deletes the
`TTV_FEEDBACK_TOKEN` SAM secret. The CLI keeps personal access token support for people and for
the read-only monitor's `TTV_PERSONAL_ACCESS_TOKEN`.

## How it differs from the staging persona login

| | Staging persona login (`src/lib/sam-login`) | SAM agent grant (here) |
|---|---|---|
| Where | Staging only, by code | Wherever the variables are set, production included |
| Audience | The site origin | The origin plus `/feedback-triage` |
| Who | A SAM project and users | A SAM project, users and agent profiles |
| Gives | A browser session as a fictional persona | No user or session: a bearer grant for one purpose's routes |
| Lasts | 5 to 240 minutes | Until the SAM token expires (about 5 minutes) |
