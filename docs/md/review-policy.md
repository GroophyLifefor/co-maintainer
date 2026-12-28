# Review policy

A review policy decides which pull requests the [GitHub App](github-app.md) reviews
on its own, which ones wait until a maintainer asks, and which are never
reviewed. It runs in [`serve`](serve.md) when a webhook arrives. You set it per
repository in the [dashboard](dashboard.md), and for new repositories as a
server default.

The policy is about the App's reviews. A [remote review](remote-review.md) from
a laptop or from [CI](ci.md) looks at a diff, not at a pull request, so it does
not apply it.

## Three actions

| Action | What happens to a pull request |
| ------ | ------------------------------ |
| Review | It is reviewed automatically |
| Wait for a request | It is left alone until a maintainer [asks](#asking-for-a-review) |
| Do not review | It is never reviewed, and asking does not change that |

## Templates

| Template | What it does |
| -------- | ------------ |
| Everyone | Every pull request is reviewed, except drafts and pull requests by bots |
| Trusted authors, automatic | Owners, members and collaborators are reviewed. Everyone else waits for a request. Drafts and bots are skipped |
| Only when requested | Nothing is reviewed until a maintainer asks |
| Custom rules | Your own list of rules, see below |
| Simple switches | The three on and off switches a repository had before policies existed, see [Existing repositories](#existing-repositories) |

## Rules

A policy is an ordered list of rules. For each pull request the first rule whose
conditions all hold decides the action. When no rule holds, the last setting,
**Any other pull request**, decides. A rule can test:

| Condition | Matches when |
| --------- | ------------ |
| Author | The author's relation to the repository is one of the ones you tick |
| Opened from a fork | The head branch lives in another repository, or in none because the fork was deleted |
| Is a draft | The pull request is a draft, or is not |
| Is by a bot | The author is a bot account, or is not |
| Labels | The pull request has at least one of the labels, compared without regard to case |
| Target branch | The pull request merges into one of the branches, by exact name |
| Changed lines | Additions plus deletions are within a minimum and a maximum |

The author's relation is GitHub's own `author_association`:

| Value | Meaning |
| ----- | ------- |
| `OWNER` | Owns the repository |
| `MEMBER` | Belongs to the organization that owns it |
| `COLLABORATOR` | Was invited to the repository |
| `CONTRIBUTOR` | Has had a commit merged before |
| `FIRST_TIME_CONTRIBUTOR` | First contribution to this repository |
| `FIRST_TIMER` | First contribution anywhere on GitHub |
| `NONE` | No relation |

A rule that asks about something GitHub did not send never matches.

## Asking for a review

A pull request that waits, or one that no rule reviews, can be started three ways:

- **The request label.** Add `co-maintainer:review` to the pull request. Adding a
  label already needs triage rights, so nothing else is checked.
- **The request comment.** Comment `/co-maintainer review` as the first words of
  a comment on the pull request. Only people in the allowed set can ask, which is
  owners, members and collaborators unless you change it.
- **Review now.** On the dashboard, a pull request that is waiting shows a
  **Review now** button on the Activity page, under **Pull requests we
  skipped**. Whoever is signed in is already allowed to ask, and the button ignores
  the round limit.

When a label or comment request starts a review, the App reacts with an eyes
emoji on the comment or the pull request, so the person who asked can see it was
picked up.

A request never overrides **Do not review**. If a rule skips the pull request, a
request is refused and the reason is recorded.

GitHub sends no fork, target branch or size with a comment, so a **comment**
request is checked again when the review starts and the pull request has been
fetched. If a rule about those three skips it, or it is over the size limit, the
review does not run and no eyes reaction is added.

### What a request covers

| Setting | Covers |
| ------- | ------ |
| Only the commit it was made on | Each new push waits for a new request |
| Every later push to the pull request | After the first review, every push is reviewed |

Comments and reviews on a waiting pull request do not start a review either. The
second setting is the one that carries an earlier request forward.

### Skipping a failed review

A review that fails ends its check run as failed, which blocks the merge where
the check is required. Two comments get past it:

| Comment | When it works | What it does |
| ------- | ------------- | ------------ |
| `/co-maintainer skip-this-commit` | Only when the review of the latest commit failed | A new check run for that commit ends as skipped, and the failed note says the review was skipped. The next commit is reviewed again |
| `/co-maintainer skip-this-pr` | Any time | Reviews are off for this pull request. A review that is running stops and posts nothing. The current commit and every later one get a check run that ends as skipped |
| `/co-maintainer review` | Any time | As above. On a pull request turned off with `skip-this-pr` it also turns reviews back on, and the policy decides what happens next |

A skipped check lets a required check pass without claiming a review happened.
The repository owner may always use the two skip comments. Anyone else only
when **Who else can skip a failed review or turn reviews off** in the
dashboard, or `skippers` in the policy, lists their relation to the
repository. A comment from anyone else is ignored, with no reply and no
reaction.

### When the server is down

The skip comments are read by the server, so they need it running. While it is
down, a **Request changes** review from the App still blocks the merge where
an approving review is required. GitHub's own **Dismiss review** gets past it
with no server:

1. Open the pull request and find the App's review on the **Conversation** tab.
2. Open the review's **...** menu and choose **Dismiss review**.
3. Write why, for example "co-maintainer is down", and confirm.

Anyone with write access to the repository can dismiss a review, unless branch
protection limits dismissals to listed people or teams. The dismissal and its
message stay on the pull request. When the server is back, it also catches up
on its own: a pull request pushed to while it was down gets a review of the new
commit, see [`serve`: Updating](serve.md#updating).

A check run the App left in progress or failed is not cleared by a dismissal.
Where that check is required, wait for the server, or have someone allowed to
bypass branch protection merge.

### Closing a finding

The owner has the last word on a finding, the model does not have to agree. A
reply of `/co-maintainer dismiss` in a finding's thread, with an optional
reason after it, closes that finding as dismissed: accepted risk, will not fix.
The same people who may skip may dismiss, and a comment from anyone else is
ignored. The bot answers in the thread, and the finding is not raised again
while its lines stay the same. The dashboard's **Findings** list has the same
**Close** button, and **Reopen** opens a dismissed or withdrawn finding again.
Each one goes to the audit log with its reason.

Asking in plain words works too. When someone who may dismiss replies in a
finding's thread that it is wrong or asks to close it, the bot closes it, even
if it still reads the code the other way. It says so in one sentence and asks
what the problem with the finding was. The answer to that question goes to the
audit log as feedback on the closed finding. When someone else asks, the bot
says a maintainer can close it and leaves it open.

When the bot agrees in a reply that a finding was wrong, it withdraws it. When
a withdrawn or dismissed finding was the last blocking one, the review asked for
changes, and the pull request is still on the commit that review read, the bot
approves that commit with a fixed text, without an AI call. Otherwise the next
round decides.

### <span id="comment-only"></span>How the review is posted

**How the review is posted** in a repository's settings, `--review-event` with
`set --repo`, or the server default under **Settings**, **Review defaults**:

| In the dashboard | Value | What the App posts |
| ---------------- | ----- | ------------------ |
| Approve or request changes | `auto` | Approve, or request changes when a finding blocks, on pull requests from the repository itself. A pull request from a fork gets a plain comment with the same findings and is never approved. The default |
| Approve or request, forks too | `auto-forks` | Like `auto`, and a pull request from a fork is approved or blocked too |
| Comment only | `comment` | A plain comment with the same findings. The bot never approves and never blocks, so it does not count toward required approvals and the merge is left to people |

A repository set to **Server default** posts the way the server default says.

A fork's author also writes what the change says about itself, which is why a fork is not approved unless you choose `auto-forks`. This holds on every path that approves, including the catch-up after the server was down.

### Round limit

**Reviews per pull request** stops the webhook after that many reviews. A request
obeys it too, and the skip reason reads `Round limit reached: 2 of 2 reviews.`
Leave it blank for no limit.

## Set it up

### In the dashboard

- **Repository settings**, card **Who gets a review.** Pick a template, read the
  diagram under **How a pull request is decided**, and open **Edit the rules** to
  change them. The diagram updates as you edit and marks a rule that an earlier
  one gets in the way of. **Save** is disabled while the policy is not valid.
  Editing a template turns it into custom rules.
- **Settings**, **Defaults for new repositories.** The template a repository
  starts with. Custom rules are set with a file, see below.
- **Add repository.** After the preview, the plan step lists the templates with
  their descriptions. The server default is selected, and you decide.

### On the command line

```sh
# The server default for new repositories
co-maintainer set --review-policy=trusted-auto

# A custom policy from a file
co-maintainer set --review-policy-file=policy.json

# Back to no default
co-maintainer set --unset=review-policy
```

A policy file is JSON. Everything except the rules can be left out:

```json
{
  "rules": [
    { "name": "draft", "when": { "draft": true }, "action": "skip" },
    {
      "name": "first time contributor",
      "when": { "association": ["FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER"] },
      "action": "on-request"
    },
    {
      "name": "small change by anyone we know",
      "when": { "association": ["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"], "changedLines": { "max": 300 } },
      "action": "review"
    }
  ],
  "default": "on-request",
  "requestLabel": "co-maintainer:review",
  "requestCommand": "/co-maintainer review",
  "requesters": ["OWNER", "MEMBER", "COLLABORATOR"],
  "mentionLimitPerPersonPerPr": 5,
  "mentionLimitPerRepo": 30,
  "approvalScope": "head",
  "maxRounds": 3
}
```

| Field | Values | Default |
| ----- | ------ | ------- |
| `rules[].action` and `default` | `review`, `on-request`, `skip` | `default` is `review` |
| `rules[].when` | `association`, `fork`, `draft`, `bot`, `labels`, `targetBranch`, `changedLines` (`min`, `max`) | No condition matches everything |
| `requestLabel` | Label name | `co-maintainer:review` |
| `requestCommand` | Text a comment starts with | `/co-maintainer review` |
| `requesters` | Author relations that may ask by comment, and whose mentions of the App and replies in a finding's thread are answered. A thread reply is also answered for the pull request's author and anyone who may dismiss | `OWNER`, `MEMBER`, `COLLABORATOR` |
| `mentionLimitPerPersonPerPr` | Whole number of 1 or more. Counts mentions and thread replies together, for one person on one pull request | `5` |
| `mentionLimitPerRepo` | Whole number of 1 or more. Counts mentions and thread replies together, for the repository | `30` |
| `skippers` | Author relations that may skip a failed review or turn reviews off, besides the owner | None |
| `approvalScope` | `head`, `pull-request` | `head` |
| `maxRounds` | Whole number of 1 or more | No limit |

A policy that cannot be read is refused and says what is wrong, for example
`unknown template "x"` or `rules[0].action must be one of review, on-request, skip`.
Nothing is saved.

## Mentions

A pull request comment that mentions the App, such as
`@co-maintainer why is this a problem?`, is answered only when the commenter is
one of the `requesters`. A reply in a finding's thread, to the finding or to
the bot's own answer, is answered when the commenter is one of the
`requesters`, is the pull request's author, or may
[dismiss findings](#closing-a-finding).

Each answer uses your model key, so answers are also limited in any 60 minutes:
5 for one person on one pull request (`mentionLimitPerPersonPerPr`) and 30 for
the whole repository (`mentionLimitPerRepo`). Both limits count mentions and
thread replies together, and hold for everyone, the owner too. A mention or a
reply that is refused gets no comment and no reaction. The
`/co-maintainer dismiss` command is not limited. You can raise either limit
under **Edit the rules** in the repository settings, or in a policy file. A
repository on **Simple switches** uses the defaults.

## Existing repositories

A repository added before policies existed keeps the three switches it had:
automatic review on or off, skip drafts, skip bots. They behave exactly as they
always did, and the repository shows **Simple switches**. Choosing a template
replaces them. On a repository that follows a policy, the switches are hidden and
changing one through the API is refused with a message that says to change the
policy instead.

A new repository with no choice follows the server default. With no server
default it behaves like **Everyone**.

## Why a pull request was skipped

**Activity**, **Pull requests we skipped** names the rule that decided, for
example `Rule 3 (trusted author): waiting for a maintainer request.` or
`Default rule: waiting for a maintainer request.` A rule without a name shows its
position only, so name the rules you write.

## Permissions

A request needs nothing new. The eyes reaction uses the Issues permission the App
already has, and a label request arrives on the `pull_request` event it already
receives. See [GitHub App](github-app.md) for the permission table.
