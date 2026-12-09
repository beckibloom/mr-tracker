export const COLUMNS = [
  { id: 'draft', label: 'Draft' },
  { id: 'agent-iteration', label: 'Agent iteration' },
  { id: 'ready-human', label: 'Ready to share' },
  { id: 'waiting-approval', label: 'Waiting for approval' },
  { id: 'approved', label: 'Approved' },
  { id: 'merge-train', label: 'Merge train' },
  { id: 'merge-failed', label: 'Merge failed' },
];

// 'merged' and 'review' are not visible columns; they feed the collapsed trays.
export function classify(card, { reviewTray = false } = {}) {
  if (card.state === 'merged') {
    if (card.pipeline.color === 'red') return 'merge-failed';
    if (card.pipeline.color === 'running') return 'merge-train'; // merge pipeline still running
    return 'merged';
  }
  // Someone else's MR you review lives only in the Your review tray. A review author's (an agent's)
  // MR is yours to track, so it moves through the columns like your own.
  if (reviewTray && card.yourReview && !card.yourReview.byReviewAuthor) return 'review';
  // Auto-merge armed before approval is still waiting on humans, not on the train.
  if (card.inMergeTrain && card.approvalsMet) return 'merge-train';
  if (card.draft) return 'draft';
  // Approval requirements met counts even with unresolved threads (by design).
  if (card.approvalsMet) return 'approved';
  // Shared = reviewers assigned, auto-merge armed, or dragged here by hand.
  if (card.inMergeTrain || card.reviewerCount > 0) return 'waiting-approval';
  const pipelinePassing = card.pipeline.color === 'green' || card.pipeline.color === 'yellow';
  // Not shareable while it can't merge: conflicts, or an MR it waits on is still open.
  const blocked = card.hasConflicts || (card.openBlockers?.length ?? 0) > 0;
  // Same bar as a review request: a clean agent review on the head, a passing pipeline, no blocker.
  if (card.agentReview.reviewed && agentReviewClean(card) && pipelinePassing && !blocked) {
    return 'ready-human';
  }
  return 'agent-iteration';
}

// Appended to steps an agent can take on its own, naming the command that runs them.
const BY_AGENT = '';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// "!972" for a blocker in the card's own project, "design-system!972" for another one.
const blockerRef = (card, key) => {
  const [project, iid] = key.split('!');
  return project === card.project ? `!${iid}` : `${project.split('/').pop()}!${iid}`;
};

function blockedReason(card) {
  const refs = (card.openBlockers ?? []).map((b) => blockerRef(card, b.key));
  const merge = refs.length > 0 ? `merge ${refs.join(', ')} first` : null;
  if (!card.hasConflicts) return merge;
  return merge ? `${merge}, then rebase` : `rebase to clear merge conflicts${BY_AGENT}`;
}

function agentWaitReason(card) {
  if (card.draft) return 'finish the Draft, then mark it ready';
  if (card.pipeline?.color === 'red') {
    const names = card.failedJobs?.names ?? [];
    return `fix the failed ${names.length > 0 ? names.join(', ') : 'pipeline'}${BY_AGENT}`;
  }
  const r = card.agentReview ?? {};
  if (!r.reviewed) return 'wait for the first agent review';
  if (!r.onHead) return 'wait for the agent review of the latest push';
  const found = [
    r.issueCount > 0 ? plural(r.issueCount, 'issue') : null,
    r.recommendationCount > 0 ? plural(r.recommendationCount, 'recommendation') : null,
  ].filter(Boolean);
  if (found.length > 0) return `fix ${found.join(' and ')} from the agent review${BY_AGENT}`;
  if (r.verdict && !r.verdict.startsWith('APPROVE')) {
    return `address the agent review (${r.verdict.toLowerCase()})${BY_AGENT}`;
  }
  if (card.pipeline?.color === 'none') return 'start a pipeline';
  return null;
}

/**
 * Whose move an open card waits on, for the Your move strip and the card's turn label. First
 * match wins; `turnReason` is set only for `you`.
 *
 *   you       merge failed · an owner decision · a review author's MR the review bot won't approve · someone
 *             else's MR waiting on your review · a Chromatic review · approved but not in the
 *             merge train
 *   author    someone else's review-tray MR that doesn't need you right now
 *   blocked   merge conflicts, or an open blocker (board link or GitLab dependency)
 *   ci        pipeline running, or in the merge train
 *   reviewer  Waiting for approval, or for the review bot to approve
 *   agent     Agent iteration, Draft, threads to answer, review requests and re-asks, and
 *             anything else
 *
 * Two agent turns carry an `agentReason`, since an agent acts on them without asking: a
 * red pipeline whose only failures are known flakes (retry), and an approved MR the merge train
 * dropped (retry the flake, then re-add).
 *
 * Every other turn carries a `waitReason`: the next step as an instruction ("merge !972 first",
 * "fix 1 issue from the agent review"), so a ‼ card waiting on someone else still says what to do.
 *
 * `column` is where the card shows (a manual override wins over the automatic column).
 */
// What a person does in Chromatic for each check that waits (server/gitlab.mjs chromaticWait).
const CHROMATIC_ACTIONS = {
  'UI Tests': 'accept or deny the snapshot changes (UI Tests)',
  'UI Review': 'approve the review (UI Review)',
};
export const chromaticStep = (chromatic) =>
  `in Chromatic, ${chromatic.checks.map((c) => CHROMATIC_ACTIONS[c.name] ?? `clear ${c.name}`).join(' and ')}`;

// GitLab merge statuses that don't stop a merge: mergeable now, or still being worked out after
// main moved (the other checks below stand in until GitLab settles).
const MERGE_STATUS_OK = new Set(['mergeable', 'checking', 'unchecked', 'approvals_syncing', 'preparing']);

// How long a `safe` risk verdict waits for the review bot's approval before the approval falls to you.
const BOT_APPROVAL_GRACE_MS = 2 * 60 * 60 * 1000;

/**
 * Whether the review bot is still expected to approve a review author's MR on its own.
 * Score-based repos: not scored yet, or scored `safe` within the grace period. Review-plan repos
 * (`mode=new`): not reviewed yet, or a head review with no critical or major finding within the
 * grace period, whatever the risk verdict (that only decides auto-merge). Otherwise the assigning
 * engineer (you) approves it.
 */
export function botWillApprove(card, now = Date.now()) {
  const risk = card.lane?.risk;
  if (card.lane?.reviewPlan) {
    const review = card.agentReview;
    if (!review?.reviewed || !review.onHead) return true;
    if (review.blockingCount == null || review.blockingCount > 0) return false;
    return now - Date.parse(review.at) < BOT_APPROVAL_GRACE_MS;
  }
  if (!risk) return true;
  if (risk.verdict !== 'safe') return false;
  return now - Date.parse(risk.at) < BOT_APPROVAL_GRACE_MS;
}

/**
 * Our saved review of the head says approve on a review author's MR: it already weighed the
 * agent review's recommendations, so they no longer count as feedback. Issues still do.
 */
const reviewWeighedRecommendations = (card) =>
  Boolean(card.yourReview?.byReviewAuthor && card.yourReview.noteVerdict === 'approve');

/**
 * The agent review of the head is clean, tend answered every finding on the MR (`weighed`: each
 * fixed or declined with evidence in the review note's thread), or it has only recommendations
 * our approve weighed.
 */
function agentReviewClean(card) {
  const r = card.agentReview;
  if (r?.clean || (r?.weighed && r.onHead)) return true;
  return Boolean(
    reviewWeighedRecommendations(card) && r?.onHead && r.issueCount === 0 && r.verdict?.startsWith('APPROVE'),
  );
}

/**
 * Ready to merge, for the green ref chip in Your move: the only thing left is to merge it (on a
 * review author's MR, approve and merge). Only MRs you merge count: your own and review
 * authors'; anyone else merges their own.
 *
 * All of: open, not Draft, not already in the train · pipeline passed (warnings allowed) and no
 * Chromatic check waiting · agent review clean on the head commit · no conflicts or open
 * blockers · approved: on your own MR, GitLab's approval rules met; on a review author's MR, our
 * saved review of the head says approve (or you already approved), plus another approver when
 * the MR needs a second human · and GitLab itself would merge it, which adds resolved threads
 * and no "request changes". On a review author's MR, GitLab's `not_approved` is fine: the
 * missing approval is yours.
 */
export function mergeReady(card) {
  if (card.state !== 'opened' || card.draft || card.inMergeTrain) return false;
  const review = card.yourReview;
  if (review && !review.byReviewAuthor) return false;
  const pipelinePassed = card.pipeline?.color === 'green' || card.pipeline?.color === 'yellow';
  if (!pipelinePassed || card.chromatic) return false;
  if (!agentReviewClean(card)) return false;
  if (card.hasConflicts || (card.openBlockers?.length ?? 0) > 0) return false;
  if (review) {
    if (review.noteVerdict !== 'approve' && !review.approved && !card.approvalsMet) return false;
    // The review bot will approve it itself: the merge isn't the only step left yet.
    if (!card.approvalsMet && !review.approved && botWillApprove(card)) return false;
    // GitLab won't take your approval (your commits are on it): a second person approves first.
    if (!card.approvalsMet && card.youCanApprove === false) return false;
    // Your approval leaves a code-owner rule unmet: an owner approves first.
    if (!card.approvalsMet && card.yourApprovalSuffices === false) return false;
  } else if (!card.approvalsMet) {
    return false;
  }
  const status = card.mergeStatus;
  return !status || MERGE_STATUS_OK.has(status) || (Boolean(review) && status === 'not_approved');
}

/**
 * Feedback on the MR that nobody has addressed yet, as short phrases, empty when there is none:
 * the agent review of the head (issues, recommendations, a verdict short of approve), our own
 * review (a saved review of the head asking for changes, or comments posted with no push or reply
 * since), and people's threads (unresolved, or a reviewer's "request changes"). An agent review of
 * an older commit doesn't count: the push may have addressed it, and a new review is on its way.
 */
export function unaddressedFeedback(card) {
  const out = [];
  const r = card.agentReview ?? {};
  if (r.reviewed && r.onHead && !r.weighed) {
    if (r.issueCount > 0) out.push(`agent: ${plural(r.issueCount, 'issue')}`);
    if (r.recommendationCount > 0 && !reviewWeighedRecommendations(card)) {
      out.push(`agent: ${plural(r.recommendationCount, 'recommendation')}`);
    }
    if (!r.issueCount && !r.recommendationCount && r.verdict && !r.verdict.startsWith('APPROVE')) {
      out.push(`agent: ${r.verdict.toLowerCase()}`);
    }
  }
  const review = card.yourReview;
  if (review?.noteVerdict === 'request-changes') out.push('our review asks for changes');
  else if (review?.feedbackAt) out.push('our comments wait on the author');
  if (card.unresolvedHumanThreads > 0) out.push(plural(card.unresolvedHumanThreads, 'unresolved thread'));
  if (card.mergeStatus === 'requested_changes') out.push('a reviewer requested changes');
  // GitLab also counts the Chromatic triage bot's thread; that one is a Chromatic step, not feedback.
  else if (
    card.mergeStatus === 'discussions_not_resolved' &&
    !(card.unresolvedHumanThreads > 0) &&
    (card.unresolvedThreads ?? 1) > 0
  ) {
    out.push('unresolved threads');
  }
  return out;
}

/**
 * Steps only you can take, short of merging, as short phrases, empty when there are none: an
 * owner decision an agent recorded (`decision`), someone else's MR waiting on your review, and
 * a step an agent flagged ‼ with a reason (`important`, the server's flag for this card).
 * Answering threads and re-asking approvers are tend's (it replies as you, credited to Claude),
 * so they count as feedback, not asks.
 */
export function yourAsks(card, important = null, decision = null) {
  const out = [];
  const review = card.yourReview;
  if (decision?.text) out.push(`decide: ${decision.text}`);
  if (review?.needsYou && !review.byReviewAuthor) out.push(`review @${review.author}'s MR`);
  if (important?.reason && !mergeReady(card)) out.push(important.reason);
  return out;
}

/**
 * The ref chip's colour in Your move, first match wins: `yours` (red) while a step only you can
 * take waits (yourAsks), `feedback` (yellow) while feedback an agent can address is unaddressed,
 * `chromatic` (blue) while a Chromatic check waits for a person, `ready` (green) when only the
 * merge is left (mergeReady), otherwise none. `why` is the chip's tooltip.
 */
export function refChip(card, important = null, decision = null) {
  if (card.state !== 'opened') return null;
  const asks = yourAsks(card, important, decision);
  if (asks.length > 0) return { status: 'yours', why: `Yours: ${asks.join('; ')}` };
  // A hold you set waits on someone else, whatever else is pending.
  if (card.holds?.length > 0) return null;
  const feedback = unaddressedFeedback(card);
  if (feedback.length > 0) return { status: 'feedback', why: `Unaddressed feedback: ${feedback.join(', ')}` };
  if (card.chromatic) return { status: 'chromatic', why: `Chromatic review needed: ${card.chromatic.checks.map((c) => c.name).join(', ')}` };
  if (mergeReady(card)) return { status: 'ready', why: 'Ready to merge' };
  return null;
}

/**
 * Your move holds only what needs a person: an owner decision, a Chromatic review, an approval
 * the review bot can't give, a review of someone else's MR, and the merge. Everything else waits
 * on an agent: answering threads, requesting and re-asking reviews, fixes, and asking the review
 * author for changes on its own MRs. `decision` is an owner decision an agent recorded for this MR.
 */
export function whoseTurn(card, column = card.autoColumn, { decision = null } = {}) {
  const you = (turnReason) => ({ turn: 'you', turnReason, agentReason: null, waitReason: null });
  const wait = (turn, waitReason) => ({ turn, turnReason: null, agentReason: null, waitReason });
  const agent = (agentReason) => ({ turn: 'agent', turnReason: null, agentReason, waitReason: agentReason });
  if (column === 'merge-failed') return you('fix the failed merge pipeline');
  if (card.state !== 'opened') return { turn: null, turnReason: null, agentReason: null, waitReason: null };
  if (decision?.text) return you(`decide: ${decision.text}`);
  // Your own hold thread ("Wait for design sign-off…"): someone else moves first.
  if (card.holds?.length > 0) return wait('blocked', `held: ${card.holds[0].text}`);
  // Chromatic holds the merge, so it comes first; a change request makes a new build anyway.
  const chromaticFirst = card.chromatic ? `${chromaticStep(card.chromatic)}, then ` : '';
  const review = card.yourReview;
  // A review author's MR: the review bot approves the low-risk ones itself, you approve the rest,
  // and an agent runs our review and sends the author every change. Once approved, the merge below.
  if (review?.byReviewAuthor && !card.draft && !card.approvalsMet && !review.approved) {
    const author = review.author;
    if (review.noteVerdict === 'request-changes' || review.feedbackAt) {
      return wait('agent', `our review asks for changes: ask @${author} for them`);
    }
    if (botWillApprove(card)) {
      if (card.chromatic) return you(chromaticStep(card.chromatic));
      if (!card.agentReview?.reviewed) {
        return wait('agent', 'no agent review yet: ask the review bot for one');
      }
      return wait('reviewer', 'wait for the review bot to approve');
    }
    if (review.noteVerdict !== 'approve') return wait('agent', 'review it');
    if (card.youCanApprove === false) {
      if (card.chromatic) return you(chromaticStep(card.chromatic));
      const why = "GitLab won't take your approval (your commits)";
      if (card.reapprovalFrom?.length > 0) {
        return wait('agent', `${why}: ask ${card.reapprovalFrom.map((u) => `@${u}`).join(', ')} to re-approve`);
      }
      return wait('reviewer', `${why}: wait for a second approver`);
    }
    if (card.yourApprovalSuffices === false) {
      if (card.chromatic) return you(chromaticStep(card.chromatic));
      const why = "your approval doesn't cover its code-owner rules";
      if (column === 'ready-human') {
        return wait('agent', `${why}: request a code owner's review`);
      }
      return wait('reviewer', `${why}: wait for a code owner`);
    }
    return you(`the review bot won't approve: ${chromaticFirst}approve @${author}'s MR`);
  }
  // Someone else's MR waiting on your review.
  if (review?.needsYou && !review.byReviewAuthor) {
    const author = review.author;
    if (review.noteVerdict === 'approve') {
      return you(`our review says approve: ${chromaticFirst}approve ${author}'s MR`);
    }
    if (review.noteVerdict === 'request-changes') {
      return you(`our review asks for changes: post its comments for @${author}`);
    }
    return you(`review, then ${chromaticFirst}approve ${author}'s MR`);
  }
  // Your comments are out on someone else's MR: the author pushes or replies next.
  if (card.yourReview?.feedbackAt && !card.draft) {
    return wait('author', `comments posted: wait for @${card.yourReview.author} to push or reply`);
  }
  // A pipeline held only by Chromatic waits for a person there, whoever's MR it is.
  if (card.chromatic && !card.draft) return you(chromaticStep(card.chromatic));
  // Someone else's MR you reviewed or approved: its next step is the author's, not yours.
  if (card.yourReview && !card.yourReview.byReviewAuthor) {
    const author = `@${card.yourReview.author}`;
    if (card.draft) return wait('author', `wait for ${author} to mark it ready`);
    if (card.yourReview.approved) return wait('author', `approved: ${author} merges it`);
    return wait('author', `wait for ${author}`);
  }
  if (card.hasConflicts || (card.openBlockers?.length ?? 0) > 0) {
    return wait('blocked', blockedReason(card));
  }
  if (!card.approvalsMet && card.reapprovalFrom?.length > 0) {
    return wait('agent', `ask ${card.reapprovalFrom.map((u) => `@${u}`).join(', ')} to re-approve`);
  }
  const flakeOnly = card.pipeline?.color === 'red' && card.failedJobs?.allFlaky;
  if (card.approvalsMet && !card.inMergeTrain && card.trainDrop) {
    return agent(flakeOnly ? `retry ${card.failedJobs.names.join(', ')}, re-add to train` : 'train drop: retry, re-add');
  }
  // A Draft can't merge, even with an approval from before it went back to Draft.
  if (card.approvalsMet && !card.inMergeTrain && !card.draft) return you('merge or add to train');
  if (flakeOnly) return agent(`retry ${card.failedJobs.names.join(', ')} (known flake)`);
  if (!card.yourReview && card.unresolvedHumanThreads > 0) {
    return wait('agent', `answer ${plural(card.unresolvedHumanThreads, 'thread')}`);
  }
  if (column === 'ready-human') return wait('agent', 'request review');
  if (column === 'merge-train') return wait('ci', 'wait for the merge train');
  if (card.pipeline?.color === 'running') return wait('ci', 'wait for the pipeline');
  if (column === 'waiting-approval') return wait('reviewer', 'wait for approval');
  return wait('agent', agentWaitReason(card));
}
