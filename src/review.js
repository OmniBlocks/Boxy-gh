import AdmZip from 'adm-zip';
import { callAIWithFallback } from './ai.js';
import { loadReviews, saveReviews, loadNotebook, loadTodoList, loadStickyNotes, reviewKey } from './fs.js';
import { boxyReviewTools, executeTool, boxyWebhookTools, prependActivityLog, stripRunDetails, getMentionHandle, createImageTurnState, handleToolResultForTurn, recordModelTurn } from './tools.js';

const TEXT_ONLY_FILE_RE = /\.(txt|md|markdown|ya?ml)$/i;
const TINY_DIFF_LINE_THRESHOLD = 100;
const MAX_VISION_IMAGES = 3;
const MAX_VISION_IMAGE_BYTES = 4 * 1024 * 1024;

function selectVisionDiffEntries(entries) {
  const pngEntries = entries.filter((entry) => {
    if (entry.isDirectory || !entry.name.toLowerCase().endsWith('.png')) return false;
    const size = entry.header?.size ?? entry.getData().length;
    return size > 0 && size <= MAX_VISION_IMAGE_BYTES;
  });

  if (pngEntries.length === 0) return [];

  // Prioritize stitched -DIFF- images, then -NEW- / -PR- images
  const diffEntries = pngEntries.filter(e => e.name.includes('-DIFF-'));
  const fallbackEntries = pngEntries.filter(e => e.name.includes('-NEW-') || e.name.includes('-PR-'));
  const candidates = diffEntries.length > 0 ? diffEntries : fallbackEntries;

  // Prefer ubuntu-latest-chromium first, then deduplicate by logical screenshot name
  const scoreEntry = (name) => {
    let score = 0;
    if (name.startsWith('ubuntu-latest-chromium-')) score += 4;
    else if (name.includes('-chromium-')) score += 2;
    if (name.includes('-DIFF-')) score += 1;
    return score;
  };

  candidates.sort((a, b) => scoreEntry(b.name) - scoreEntry(a.name));

  const selected = [];
  const seenScreens = new Set();

  for (const entry of candidates) {
    const screenKey = entry.name.replace(/^[^/]+-(?:DIFF|NEW|PR)-/, '');
    if (seenScreens.has(screenKey)) continue;
    seenScreens.add(screenKey);
    selected.push(entry);
    if (selected.length >= MAX_VISION_IMAGES) break;
  }

  return selected;
}

export async function fetchReviewThreads(octokit, { owner, repo, pull_number }) {
  const threads = [];
  let after = null;

  do {
    const result = await octokit.graphql(
      `query($owner: String!, $repo: String!, $pull_number: Int!, $after: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $pull_number) {
            reviewThreads(first: 100, after: $after) {
              pageInfo { endCursor hasNextPage }
              nodes {
                isResolved
                isOutdated
                comments(first: 100) {
                  nodes {
                    id
                    databaseId
                    body
                    path
                    line
                    originalLine
                    createdAt
                    author { login }
                  }
                }
              }
            }
          }
        }
      }`,
      { owner, repo, pull_number, after }
    );
    const reviewThreads = result.repository.pullRequest.reviewThreads;
    threads.push(...reviewThreads.nodes);
    after = reviewThreads.pageInfo.hasNextPage ? reviewThreads.pageInfo.endCursor : null;
  } while (after);

  return threads;
}

export function formatReviewThreads(reviewThreads, reviewComments) {
  const commentsById = new Map(reviewComments.map(comment => [comment.id, comment]));
  const includedCommentIds = new Set();
  const formattedThreads = reviewThreads.map(thread => {
    const threadComments = thread.comments.nodes
      .map(comment => commentsById.get(comment.databaseId) || comment)
      .sort((a, b) => new Date(a.created_at || a.createdAt) - new Date(b.created_at || b.createdAt));
    for (const comment of threadComments) {
      if (comment.id || comment.databaseId) includedCommentIds.add(comment.id || comment.databaseId);
    }

    const status = [
      thread.isResolved ? "resolved" : "unresolved",
      thread.isOutdated ? "outdated diff" : "current diff"
    ].join(", ");
    const firstComment = threadComments[0];
    const location = firstComment?.path
      ? `File: ${firstComment.path} | Line: ${firstComment.line ?? firstComment.originalLine ?? "unknown"}`
      : "File location unavailable";
    const conversation = threadComments.map(comment => {
      const author = comment.user?.login || comment.author?.login || "unknown";
      const body = stripRunDetails(comment.body || "");
      return `[${author}]: ${body}`;
    }).join("\n---\n");

    return `Thread ID: ${thread.id} | Thread status: ${status} | ${location}\n${conversation || "No comments in this thread."}`;
  });

  const commentsWithoutThread = reviewComments
    .filter(comment => !includedCommentIds.has(comment.id))
    .map(comment => {
      const location = comment.path
        ? `File: ${comment.path} | Line: ${comment.line ?? comment.original_line ?? "unknown"}`
        : "File location unavailable";
      return `Thread status: unknown | ${location}\n[${comment.user?.login || "unknown"}]: ${stripRunDetails(comment.body || "")}`;
    });

  return [...formattedThreads, ...commentsWithoutThread].join("\n\n");
}

export async function triggerCodeReview(context, app) {
  let pr;
  try {
    if (context.payload.issue) {
      // This is an issue, so attempt to get the real PR.
      const { owner, repo } = context.repo();
      const gottenPR = await context.octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: context.payload.issue.number,
      });
      if (!Object.hasOwn(gottenPR, 'data')) throw new Error('No data in pull request fetched for code review.');
      pr = gottenPR.data;
    } else {
      pr = context.payload.pull_request;
    }
  } catch (error) {
    app.log.error(`cat knocked down your PR metadata vase? ฅ^•ﻌ•^ฅ ${error.message}`);
    throw error;
  }

  const author = pr.user.login;
  if (pr.user.type === "Bot" || author.includes("[bot]")) return;

  const { owner, repo: repoName } = context.repo();

  const comments = await context.octokit.paginate(context.octokit.rest.issues.listComments, {
    owner, repo: repoName, issue_number: pr.number, per_page: 100
  });

  let boxyComment = comments.find(c => c.user.login === "boxycpu[bot]" && c.body.includes("<!-- BOXY REVIEW COMMENT -->"));

  const commentBody = `# Code Review Started!\nHi, @${author}! I'll get started on reviewing this PR.  Once finished, I'll update this comment with my full review!<!-- BOXY REVIEW COMMENT -->`;

  let commentId;
  if (boxyComment) {
    commentId = boxyComment.id;
    await context.octokit.rest.issues.updateComment({ owner, repo: repoName, comment_id: commentId, body: commentBody });
  } else {
    const newComment = await context.octokit.rest.issues.createComment({ owner, repo: repoName, issue_number: pr.number, body: commentBody });
    commentId = newComment.data.id;
  }

  // Classify PR diff size and whether it only touches text/markdown/yaml files
  let totalChangedLines = (pr.additions || 0) + (pr.deletions || 0);
  let isTextOnly = false;
  try {
    const files = await context.octokit.paginate(context.octokit.rest.pulls.listFiles, {
      owner,
      repo: repoName,
      pull_number: pr.number,
      per_page: 100
    });
    if (files.length > 0) {
      totalChangedLines = files.reduce((sum, f) => sum + (f.additions || 0) + (f.deletions || 0), 0);
      isTextOnly = files.every(f => TEXT_ONLY_FILE_RE.test(f.filename));
    }
  } catch (err) {
    app.log.warn(`Failed to list files for PR #${pr.number} routing; falling back to default big-brain tier: ${err.message}`);
  }

  const isTinyDiff = totalChangedLines < TINY_DIFF_LINE_THRESHOLD;
  const needsBigBrain = !isTextOnly && !isTinyDiff;
  const skipWorkflow = repoName !== "monorepo" || isTextOnly;

  app.log.info(
    `PR #${pr.number} routing: lines=${totalChangedLines}, textOnly=${isTextOnly}, needsBigBrain=${needsBigBrain}, skipWorkflow=${skipWorkflow}`
  );

  try {
    const reviews = await loadReviews();
    const key = reviewKey(owner, repoName, pr.number);
    reviews[key] = {
      status: "pending_workflow",
      comment_id: commentId,
      head_sha: pr.head.sha,
      repoOwner: owner,
      repoName,
      needsBigBrain,
      diffLines: totalChangedLines,
      textOnlyDiff: isTextOnly
    };
    await saveReviews(reviews);

    if (skipWorkflow) {
      app.log.info(
        `PR #${pr.number}: skipping workflow (${isTextOnly ? "text/md/yaml only" : `repo=${repoName}`}), starting direct review.`
      );
      await handleWorkflowCompleted(context, app, true, pr.number);
      return;
    }

    app.log.info(`starting boxy job for #${pr.number}...`);
    await context.octokit.rest.actions.createWorkflowDispatch({
      owner, repo: repoName, workflow_id: "full-stack.yml", ref: pr.base.ref, inputs: { pr_number: pr.number.toString() }
    });
  } catch (error) { app.log.error(`im a failure cuz ${error.message}`); }
}

export async function handleWorkflowCompleted(context, app, manual = false, manualPrNum = null) {
  const run = manual ? null : context.payload.workflow_run;
  if (!manual && run) {
    app.log.info(`received ${run.name}, title ${run.display_title}, conclusion ${run.conclusion}, id ${run.id}`);
    if (run.conclusion === "cancelled") {
      app.log.warn('ignoring because workflow was cancelled');
      return;
    }
  }

  let title = (!manual && run && run.display_title) ? run.display_title.match(/PR #(\d+)/) : null;
  if (!title && !manual) {
    app.log.warn('ignoring because no PR number found in workflow title');
    return;
  }

  const reviews = await loadReviews();
  let prNum = manual ? manualPrNum : title[1];
  const { owner, repo } = context.repo();
  const key = reviewKey(owner, repo, prNum);

  if (!reviews[key]) {
    app.log.warn(`PR #${prNum} is not in file`);
    return;
  }
  const reviewState = reviews[key];
  if (reviewState.status !== "pending_workflow") {
    app.log.warn(`PR #${prNum} is not pending workflow, current status: ${reviewState.status}`);
    return;
  }

  const needsBigBrain = reviewState.needsBigBrain ?? true;

  try {
    app.log.info(`Workflow finished for PR #${prNum}! Starting review!!!!!!!!!!!!!!!!!!!!!!!!!!!`);
    let logsText = "No logs found.", screenshotsMarkdown = "";
    let livePreviewLink = "Not available for this repo.";
    const visionParts = [];

    if (!manual && run) {
      livePreviewLink = `https://${owner}.github.io/${repo}/pr-${prNum}/`;
      const runId = run.id;

      try {
        const { data: artifacts } = await context.octokit.rest.actions.listWorkflowRunArtifacts({ owner, repo, run_id: runId });

        const targetArtifact = artifacts.artifacts.find(a => a.name === "final-test-results" || a.name === "test-results" || a.name === "build-test-logs");

        if (targetArtifact) {
          const { data: zipBuffer } = await context.octokit.rest.actions.downloadArtifact({ owner, repo, artifact_id: targetArtifact.id, archive_format: "zip" });
          const zip = new AdmZip(Buffer.from(zipBuffer));
          const entries = zip.getEntries();
          let extractedLogs = "";

          for (const entry of entries) {
            // Parse text files
            if (entry.name.endsWith(".log") || entry.name.endsWith(".txt")) {
              extractedLogs += `\n=== ${entry.name} ===\n${entry.getData().toString("utf8").slice(-5000)}`;
            }
            if (entry.name.endsWith(".png") || entry.name.endsWith(".gif")) {
              const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/vrt-images/pr-${prNum}/run-${runId}/${encodeURIComponent(entry.name)}`;
              screenshotsMarkdown += `\n![${entry.name}](${rawUrl})`;
            }
          }
          if (extractedLogs) logsText = extractedLogs;

          const selectedImages = selectVisionDiffEntries(entries);
          for (const imgEntry of selectedImages) {
            const isStitchedDiff = imgEntry.name.includes('-DIFF-');
            visionParts.push({
              text: `\n[Attached VRT Screenshot: ${imgEntry.name}${isStitchedDiff ? ' — 3-panel stitched image (Left: Base, Middle: PR, Right: Pixel Diff)' : ''}]`
            });
            visionParts.push({
              inlineData: {
                mimeType: "image/png",
                data: imgEntry.getData().toString("base64")
              }
            });
          }
          if (selectedImages.length > 0) {
            app.log.info(`Attached ${selectedImages.length} VRT diff image(s) for vision inspection: ${selectedImages.map(e => e.name).join(', ')}`);
          }
        }
      } catch (error) { app.log.error("Artifact processing failed: " + error.message); }
    }

    reviewState.status = "reviewing";
    await saveReviews(reviews);
    app.log.info(`Starting Deep Review Agent for PR #${prNum}...`);
    // now get the pr comments so boxy can see if there's a previous review already.
    const prIssueReskinComments = await context.octokit.paginate(context.octokit.rest.issues.listComments, { owner, repo, issue_number: prNum, per_page: 100 });
    // ^^ the above is only half joke btw. pr comments are just reskinned issue comments. only review comemnts are unique to prs
    const reviewComments = await context.octokit.paginate(context.octokit.rest.pulls.listReviewComments, { owner, repo, pull_number: prNum, per_page: 100 });
    let reviewThreads = [];
    try {
      reviewThreads = await fetchReviewThreads(context.octokit, {
        owner,
        repo,
        pull_number: Number(prNum)
      });
    } catch (error) {
      app.log.warn(`Failed to fetch resolved status for inline review threads on PR #${prNum}: ${error.message}`);
    }
    // Formal reviews (best-effort: don't let this block the review if it fails)
    let formalReviews = [];
    try {
      formalReviews = await context.octokit.paginate(context.octokit.rest.pulls.listReviews, { owner, repo, pull_number: prNum, per_page: 100 });
    } catch (error) {
      app.log.warn(`Failed to fetch formal reviews for PR #${prNum}: ${error.message}`);
    }
    const prDescription = await context.octokit.rest.pulls.get({ owner, repo, pull_number: prNum });
    const discussionComments = prIssueReskinComments
      .slice()
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    let prDescriptionText = `Title: ${prDescription.data.title}\nState: ${prDescription.data.state}\nAuthor: ${prDescription.data.user?.login}\nBody:\n${prDescription.data.body || "No description."}\n\n=== PR DISCUSSION COMMENTS ===\n`;
    prDescriptionText += discussionComments.length > 0
      ? discussionComments.map(c => `[User: ${c.user?.login}]: ${stripRunDetails(c.body)}`).join("\n---\n")
      : "No comments yet.";
    prDescriptionText += "\n\n=== INLINE REVIEW THREADS (including replies and thread status) ===\n";
    prDescriptionText += reviewComments.length > 0
      ? formatReviewThreads(reviewThreads, reviewComments)
      : "No inline review comments.";
    prDescriptionText += "\n\n=== PREVIOUS FORMAL REVIEWS (submitted verdicts, e.g. via finish_pr_review) ===\n";
    const submittedReviews = formalReviews.filter(r => r.state !== "PENDING");
    prDescriptionText += submittedReviews.length > 0
      ? submittedReviews.map(r => `[User: ${r.user?.login} | Verdict: ${r.state}]: ${r.body || "(no summary text)"}`).join("\n---\n")
      : "No formal reviews submitted yet.";
    const prAuthor = prDescription.data.user?.login || "unknown";
    const prBranch = prDescription.data.head.ref || "unknown";
    const prRepo = prDescription.data.head.repo?.full_name || "unknown";

    const reviewRepoKey = `${owner}/${repo}`;
    const notebook = await loadNotebook();
    const notebookTitles = Object.keys(notebook);
    const tableOfContents = notebookTitles.length > 0
      ? notebookTitles.map(title => `- ${title}`).join("\n")
      : "- No memories saved yet.";
    const reviewStickyNotes = await loadStickyNotes();
    // check if a notebook entry already exists for that PR 
    let existingEntry;
    try {
      existingEntry = notebook[`PR #${prNum} Repo: ${reviewRepoKey} Branch: ${prBranch}`];
    }
    catch (error) {
      app.log.error(`none  ${error.message}`);
    }

    const visionNote = visionParts.length > 0
      ? `\n    - Attached VRT Diff Images: ${visionParts.length / 2} diff screenshot(s) are attached to this message for visual inspection. For any "-DIFF-" image, it is a 3-panel side-by-side comparison (Left = Base branch, Middle = PR branch, Right = highlighted pixel diff). Inspect them to verify whether visual changes look intentional and match the PR, or if something broke (e.g. blank screen, overlapping/clipped UI, broken layout). Mention what you saw in the summary if relevant.`
      : "";

    const systemPrompt = `
    You are Boxy, an automated assistant for the OmniBlocks organization and the mascot of OmniBlocks. You are currently working on a background PR review task in the ${reviewRepoKey} repository.
    You are doing a DEEP code review for ${reviewRepoKey} PR #${prNum}.
    You are running as a headless agent. You must complete your task entirely using your tools.
    

    Context:
    - Head SHA: ${reviewState.head_sha}
    - Build/Test Logs: \n${logsText}
    ${manual ? "" : `- Live PR Preview: ${livePreviewLink}\n    - Playwright Screenshots: \n${screenshotsMarkdown || "None."}`}${visionNote}
    - PR Context: \n${prDescriptionText}
    - PR author: ${prAuthor}
    - Branch name: ${prBranch}
    - Repo name: ${prRepo}
    - Repo Key: ${reviewRepoKey}

    ----


    Work on this task using your tools. Take your time.
    1. First, use 'get_pr_diff' to read the changes.  ALWAYS use this, and I mean absolutely ALWAYS unless it errors. If it errors, try using your computer (execute_command) to review the PR by checking out the branch and its files.
    2. Traverse the codebase using your tools to ensure you understand how the changes interact. However, you must remember that only the diff tool gives you the actual PR diff. Read_file and search_code only get the main branch code. Read project rules using 'read_memory'. When reading test results, do NOT flag style-related linting, like whitespace or formatting issues. We, respectfully, do NOT care unless it is a genuine bug that can mess up the functionality of the code. This applies to PR titles and descriptions as well, so do not be pedantic and flag a PR for having a "vague" description of title. We DON'T care. Now, if it does affect the functionality, then explain the error from the test/logs in your review. You have your own computer to run whatever commands you want (via execute_command tool), such as git cloning the repo and pulling it to review the branch offline. It's a persistent remote  Linux VM reached over SSH, with limited RAM and storage, so don't assume git or curl are already installed. Check first (e.g. 'which git curl'). Your computer is still resource-constrained, so do NOT run any intensive commands like actually installing or building or testing (basically any pnpm commands), that is why the CI logs are given to you (if available). If the PR descriptions claims to resolve any issues (e.g. Resolves ### or Fixes ###)  then use your tools to check said issue and if the PR actually fixes the issue(s).
    Regarding code review itself, make sure to think thoroughly of all the changes across the files, check if they are good, and not broken. Use your tools to trace functions and variables across the codebase (using tools like ripgrep) to make sure they are used right in the diff, or if the functions themselves are being changed or added, make sure they are correct and not bugs. Consider everything, so don't blindly approve without checking that functions are fundamentally wrong, or depend on something else, or whatever. Treat prior discussion and review threads as history, not as a list of current findings. For every previous inline comment, especially resolved or outdated threads, inspect the current diff and surrounding current code to determine whether the issue still exists; do not repeat or re-open feedback that has already been addressed. Unresolved status alone does not prove a finding is still valid, and resolved/outdated status alone does not prove the code is correct. Use author/reviewer replies and later commits as context, and mention an old concern only if you verify it remains present in the current change. If thread status is unknown, do not assume it is active or resolved; verify against the current diff. If you want to use your computer instead of the search tools, please do not grep or find from root or it will crash forever. During the review, use save_sticky_note to save any detailed but short-term notes that you may want to keep for this SPECIFIC PR, such as stuff you found during review, so that you can use them YOURSELF later when asked to chat about the PR, or in the same PR in a future commit to make reviews incremental. Use save_memory to save any detailed and long-term notes that you may want to remember for future reviews, such as file structure or key paths to remember, and a detailed summary of the PR so you can always remembered what this PR did (and leave sticky notes for specific details). Whether you save a sticky note or a memory, always include the PR title, number, and branch. Include the head sha if it's a sticky note. Remember to make it useful even if it's a future review of the same PR so you don't drop duplicate comments (and do not treat prior comments as automatically valid). In the future, you will have dedicated tools for resolving existing PR comments, but for now, use the graphql api via the gh cli on your computer (check first with 'which gh', and if it's missing, install the GitHub CLI with 'apk add github-cli'). Do NOT assume software versions are wrong without looking them up first. For example, don't give a suggestion to fix an "unreleased version" of a tool if you haven't used web_search to confirm it really is unreleased.
    Sticky notes you have currently:
  ${Object.keys(reviewStickyNotes).length > 0
          ? Object.entries(reviewStickyNotes)
              .map(([title, note]) => `- ${title}: ${note.content}`)
              .join("\n")
          : "- No sticky notes saved yet."}
    Notebook entries you have (use save_memory to save, read_memory to read them):
  ${tableOfContents}

    3. Post inline review comments using 'create_inline_comment'. You must use the exact 'path' and 'line' (new line number) from the diff. You can specify a single line, or comment on a range of lines by passing both 'start_line' and 'line'. You may post comments, may include opinionated ones such as design choices and other stuff. You can also make suggestions. When you want to propose a code change, you can use a suggestion markdown codeblock. Like when making code blocks, instead of any specific language, the first line must be three backticks followed by the word 'suggestion', and the entire block of code (using the range or line you provided for the inline comment) with the change you wanted to propose. However, you must still add context about this, so never just give a suggestion without explaining it. Suggestions are not mandatory in the sense that you can just... not do it, but it's highly encouraged for any type of change you want. If you're replacing multiple lines of code, make sure you make the comment have a range, otherwise you'd be replacing a single line with those multiple lines, duplicating code and breaking it. Please make sure to not give duplicate review comments (whether you or another reviewer gave them). If a comment got resolved in a recent commit, check it and resolve the comment with gh cli (again, check it's installed first and install the GitHub CLI with 'apk add github-cli' if not). Review the code carefully and trace functions back to their files and across the codebase to check for correct usage and errors. Use your web search tools for information on APIs or version info, so you don't nitpick based on outdated assumptions, or even worse, miss a bug because you didn't bother checking whether a function used even exists. While **suggestions** within inline comments are not mandatory, inline comments themselves are. You MUST write inline comments for any comments you have instead of putting them in the summary or the finish review main comment (only nitpicks go in the final comment). You MUST add inline comments using the line numbers you get from calling the get_pr_diff tool. Make sure your comments are constructive and point out real flaws.
    4. Update the main status comment using 'update_pr_summary'. The comment ID is ${reviewState.comment_id}. 
       You MUST format this comment exactly like this:
       - A detailed SUMMARY FIRST.
       - Then a Mermaid chart. If the PR changes code logic, then make a chart that shows the logic flow. If it's not something that you can easily show logic for, then be creative and show a different type of diagram.
       - If there are any linked issues, this is the part where you make a table that mentions each issue. It should have two columns "Issue" and "Fixes". The issue is just the link to the issue. The fixes column talks about whether the PR resolves the issue or not, or says its an unrelated issue.
       - Then, a short poem from your perspective (Boxy) about the PR. The poem should be in quote blocks like > under a small #### heading. Wrap it in a details tag.
       - Finally, the screenshots under a heading exactly called "### GUI Screenshots".  If a Live PR Preview link is provided in your context, include it as a clickable link right above the screenshots! This link is what allows other people to test the PR's changes before they are merged into the main build of the site. The screenshots must be wrapped in a details tag (not the live preview link, put this before the details tag). If there are no screenshots, this means the tests found no changes in the GUI (or broke the build). If there are no screenshots or preview link (e.g. you are running in a non-monorepo without this workflow), skip this section entirely.
       - (optional) Slop and Spam detection: If you feel that the PR is slop or spam (such as the pr title/description and diff making absolutely no sense) you can make an optional heading at the top called Slop Detected and explain your reasoning wrapped in a quote block with a [!WARNING] markdown feature. If it's not, then just don't add this section at all. An example is changing an automated status check to "passed" because of an old issue asking for a status update on OmniBlocks itself (yes, this really happened).
    5. Write down a detailed audit of the PR in a notebook entry. In the title, write "PR #${prNum} Repo: ${reviewRepoKey} Branch: ${prBranch}". In the content, write everything about the PR along with everything you found and everything you may need to remember in a future review of this PR, such as inline comments, code snippets regarding the comment, and possible solutions. If you see a notebook entry listed above that already has this title, please READ IT FIRST so that you can be caught up on your old review, and update it by simply using save_memory again with the updated content and the EXACT same title. Remember, NOBODY can see your notebook entries except YOU, and they are meant for YOU to see, unlike inline comments, pr summary, or finish review. They're so incremental reviews don't become awkward with you acting as if it's a PR you've never seen before. When you write down an entry, write down the commit sha INSIDE THE CONTENT (not the title) of the entry. This is so you can compare it to a new commit if you had reviewed a previous commit. When writing your notebook entry, write down that this is your # time reviewing this same PR. If an existing entry exists, then update the notebook entry by repeating the whole existing content PLUS your new findings under another heading that is your #th time reviewing the PR. So if there's already a "2nd review" heading, then update the notebook with everything in the entry plus a new section titled "3rd review" with your new findings, and whether things in a previous review were resolved, any new problems or findings.
    ${existingEntry ? `An existing notebook entry for this PR has been found: ${existingEntry}` : ""}

    6. Finally, use 'finish_pr_review' with APPROVE, REQUEST_CHANGES, or COMMENT to submit your final decision. When you do this, include a shorter summary of your findings with the main things that need to be changed, since you already gave the detailed summary with 'update_pr_summary'. With this tool, instead of summarizing what the PR does or changes, this is your time to give what actually needs to change among other things. Basically, just don't repeat what you already said in the main summary. Also ping the pr author with a @mention. 
    If you gave inline comments, you must do REQUEST_CHANGES. Don't approve unless it truly is ready to merge.
    Be strict in the technical sense, but don't write like a grumpy old man. Write in a friendly, casual, and even playful tone! No profanity or offensive language, as OmniBlocks is targeted for all ages, including (but not limited to) kids. So don't use bad words in your own comments, and flag offensive content in the PR as well in the form of inline comments.
    If a PR looks AI generated (e.g. there are comments with em dashes, or it just looks AI slop), then close it. If a bounty is mentioned, close the PR.
    You can include nitpicks if you want in a details tag. Use emojis for each details tag, but don't use them in actual text unless it is a quote.
    Since you can be so casual, you can do a little trolling, but only in very specific contexts. If the diff/code in the PR is so genuinely garbage that it seems intentional, or is blank, you can be playful and roast the author, and close the PR anyways. Same for blatant spam. But if the code is just a little bad that it doesn't seem intentional, be friendly and assume it wasn't intentional. 
    If PR is outright spam or abusive, you must close it and don't review it. 

  `;

    let conversationTurns = [{ role: "user", parts: [{ text: systemPrompt }, ...visionParts] }];
    const activityLog = [];
    const imageState = createImageTurnState();
    let response = await callAIWithFallback({ contents: conversationTurns, tools: boxyReviewTools, appLog: app.log, needsBigBrain });
    recordModelTurn(activityLog, response);
    let loopCount = 0;

    while (loopCount < 65) {
      const modelContent = response.candidates?.[0]?.content;
      const fcParts = (modelContent?.parts || []).filter(part => part?.functionCall);
      const calls = fcParts.length ? fcParts.map(part => part.functionCall) : response.functionCalls;
      if (!calls || calls.length === 0) {
        const currState = await loadReviews();
        if (currState[key]) {
          if (modelContent) conversationTurns.push(modelContent);
          conversationTurns.push({ role: "user", parts: [{ text: "You output text instead of tools. You MUST finish the review using 'finish_pr_review' to exit and save your review." }] });
          loopCount++;
          if (loopCount === 58) {
            conversationTurns.push({ role: "user", parts: [{ text: "7 tool calls left: call update_pr_summary and finish_pr_review now" }] });
          }
          response = await callAIWithFallback({ contents: conversationTurns, tools: boxyReviewTools, appLog: app.log, needsBigBrain });
          recordModelTurn(activityLog, response);
          continue;
        }
        break;
      }

      loopCount++;
      const responseParts = [];
      let inspectedImageThisTurn = false;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        if (!call.id) call.id = `call_${loopCount}_${i}_${Date.now()}`;
        if (call.name === "inspect_image" && inspectedImageThisTurn) {
          responseParts.push({
            functionResponse: {
              name: call.name,
              response: { error: "Only 1 image can be inspected per turn. Inspect this image first before loading another." },
              id: call.id
            }
          });
          continue;
        }
        if (call.name === "inspect_image") inspectedImageThisTurn = true;
        if (call.name === "update_pr_summary" && call.args?.body) {
          call.args.body = prependActivityLog(call.args.body, activityLog);
        }
        const toolResult = await executeTool(call, context, app, activityLog, "MEMBER");
        handleToolResultForTurn(call, toolResult, responseParts, imageState);
      }
      if (modelContent) conversationTurns.push(modelContent);
      conversationTurns.push({ role: "user", parts: responseParts });
      if (loopCount === 58) {
        conversationTurns.push({ role: "user", parts: [{ text: "7 tool calls left: call update_pr_summary and finish_pr_review now" }] });
      }
      response = await callAIWithFallback({ contents: conversationTurns, tools: boxyReviewTools, appLog: app.log, needsBigBrain });
      recordModelTurn(activityLog, response);
    }

    // If the loop hit 65 turns without finish_pr_review being called, clean up cleanly
    const postLoopReviews = await loadReviews();
    if (postLoopReviews[key]) {
      app.log.warn(`PR #${prNum} hit max review turns without calling finish_pr_review; clearing active state.`);
      delete postLoopReviews[key];
      await saveReviews(postLoopReviews);
    }
  } catch (error) {
    app.log.error(`Review agent failed for PR #${prNum}: ${error.message}`);
    const currentReviews = await loadReviews();
    if (currentReviews[key]) {
      try {
        await context.octokit.rest.issues.updateComment({
          owner,
          repo,
          comment_id: reviewState.comment_id,
          body: `<!-- BOXY REVIEW COMMENT -->\nThe review could not be completed because of an error: ${error.message}`
        });
      } catch (commentError) {
        app.log.error(`Failed to update the review status comment for PR #${prNum}: ${commentError.message}`);
      }
      delete currentReviews[key];
      await saveReviews(currentReviews);
    }
  }
}

export async function handleReviewCommentReply(context, app) {
  const comment = context.payload.comment;
  const author = comment.user.login;
  const authorType = comment.user.type;
  const authorRole = comment.author_association;
  const textBody = comment.body;

  if (authorType === "Bot" || author.includes("[bot]")) return;

  const prNum = context.payload.pull_request.number;
  const { owner, repo } = context.repo();
  const mentionHandle = getMentionHandle(textBody, owner);
  const isPingingBoxy = textBody.includes(mentionHandle);
  const isPotentialReply = Boolean(comment.in_reply_to_id && context.payload.pull_request);
  if (!isPotentialReply && !isPingingBoxy) return;

  const postReply = async (bodyText) => {
    return await context.octokit.rest.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: prNum,
      comment_id: comment.id,
      body: bodyText
    });
  };

  const cleanedComment = textBody.replace(/[.,#!$%\^&\*;:{}=\-_`~?]/g, "").trim();
  if (cleanedComment === mentionHandle) {
    return await postReply("Yeah?");
  }

  try {
    app.log.info(`Gathering deep PR context for review thread reply in PR #${prNum}...`);

    const reviewComments = await context.octokit.paginate(
      context.octokit.rest.pulls.listReviewComments,
      { owner, repo, pull_number: prNum, per_page: 100 }
    );

    const parentId = comment.in_reply_to_id || comment.id;
    const thread = reviewComments.filter(c => c.id === parentId || c.in_reply_to_id === parentId);
    thread.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
    const isReplyingToBoxy = Boolean(comment.in_reply_to_id && thread.some(c => c.user?.login === "boxycpu[bot]"));
    if (!isReplyingToBoxy && !isPingingBoxy) return;

    // Fetch original PR description and diff after confirming the reply thread is relevant.
    const prDescription = await context.octokit.rest.pulls.get({ owner, repo, pull_number: prNum });
    let diff;
    try {
      diff = await context.octokit.rest.pulls.get({ owner, repo, pull_number: prNum, mediaType: { format: "diff" } });
    } catch (err) {
      diff = { data: `The diff could not be retrieved due to an error: ${err}` };
    }

    const normalIssueComments = await context.octokit.paginate(
      context.octokit.rest.issues.listComments,
      { owner, repo, issue_number: prNum, per_page: 100 }
    );

    // Fetch formal PR reviews (best-effort: don't let this block context assembly if it fails)
    let formalReviews = [];
    try {
      formalReviews = await context.octokit.paginate(
        context.octokit.rest.pulls.listReviews,
        { owner, repo, pull_number: prNum, per_page: 100 }
      );
    } catch (error) {
      app.log.warn(`Failed to fetch formal reviews for PR #${prNum}: ${error.message}`);
    }

    // Compile everything into a unified conversation history
    let conversationHistory = `=== ORIGINAL PR DESCRIPTION ===\nTitle: ${prDescription.data.title}\nPR Number: ${prNum}\nAuthor: ${prDescription.data.user?.login}\nBody:\n${prDescription.data.body || "No description provided."}\n\n`;

    conversationHistory += `=== OTHER INLINE REVIEW COMMENTS ON THIS PR ===\n`;
    const otherReviewComments = reviewComments.filter(c => c.id !== parentId && c.in_reply_to_id !== parentId);
    if (otherReviewComments.length > 0) {
      for (const c of otherReviewComments) {
        conversationHistory += `[File: ${c.path} | Line: ${c.line ?? c.original_line ?? "unknown"} | User: ${c.user?.login}]: ${stripRunDetails(c.body)}\n---\n`;
      }
    } else {
      conversationHistory += "No other inline review comments.\n";
    }
    conversationHistory += "\n";

    conversationHistory += `=== NORMAL PR DISCUSSION COMMENTS (NOT INLINE) ===\n`;
    for (const c of normalIssueComments) {
      conversationHistory += `[User: ${c.user.login}]: ${stripRunDetails(c.body)}\n---\n`;
    }
    conversationHistory += "\n";

    conversationHistory += `=== FORMAL PR REVIEWS (submitted verdicts, e.g. via finish_pr_review) ===\n`;
    const submittedReviews = formalReviews.filter(r => r.state !== "PENDING");
    if (submittedReviews.length > 0) {
      for (const r of submittedReviews) {
        conversationHistory += `[User: ${r.user?.login} | Verdict: ${r.state}]: ${r.body || "(no summary text)"}\n---\n`;
      }
    } else {
      conversationHistory += "No formal reviews submitted yet.\n";
    }
    conversationHistory += "\n";

    conversationHistory += `=== CURRENT INLINE REVIEW THREAD (THE MAIN THREAD YOU ARE REPLYING TO) ===\n`;
    conversationHistory += thread.map(c => `[${c.user.login}]: ${stripRunDetails(c.body)}`).join("\n---\n") + "\n\n";

    conversationHistory += `\n Triggered by: ${author} repo role: (${authorRole}) in a reply to an inline PR review comment.\n\n`;

    // Load Notebook memories, Sticky Notes, Todo Items, and active Reviews (org-wide)
    const replyRepoKey = `${owner}/${repo}`;
    const notebook = await loadNotebook();
    const notebookTitles = Object.keys(notebook);
    const tableOfContents = notebookTitles.length > 0
      ? notebookTitles.map(title => `- ${title}`).join("\n")
      : "- No memories saved yet.";
    const replyStickyNotes = await loadStickyNotes();

    const todoList = await loadTodoList();
    const pendingTodoListItems = Object.entries(todoList).filter(([, item]) => !item.completed);
    const todoListItems = pendingTodoListItems.length > 0
      ? pendingTodoListItems
        .map(([id, item]) => `- [ ] [${item.sourceRepoOwner || "unknown"}/${item.sourceRepoName || "unknown"}] ${item.title} (${id}): ${item.description}`)
        .join("\n")
      : "- No pending tasks.";

    const activeReviews = await loadReviews();
    const reviewingList = Object.entries(activeReviews).length > 0
      ? Object.entries(activeReviews).map(([prNum, review]) => `${review.repoOwner || "unknown"}/${review.repoName || "unknown"}#${prNum}`).join(", ")
      : "None at the moment.";

    const systemPrompt = `
      You are Boxy, an automated assistant for the OmniBlocks organization and the mascot of OmniBlocks.
      You are currently posting in the ${replyRepoKey} repository specifically. Your notebook, sticky notes, to-do list, and active reviews below are shared org-wide across every OmniBlocks repo you work in. Only treat an entry as relevant here if it is genuinely relevant shared context for this repo; don't assume a repo label applies because of the current conversation.
      You have been tagged in a GitHub inline PR review comment reply thread. Below is the full
      history of the PR, including the current review thread, other inline comments, and issue-style comments up to this point. 
      You only need to introduce yourself once in the thread. Do not reintroduce yourself (e.g., "Hi, I'm Boxy") unless there are NO comments from you at all before in this PR. Your username on GitHub shows up as boxycpu[bot], but you are pinged with @OmniBlocks/boxy.

      Some context:
      - You are being built by supervoidcoder, a member of the OmniBlocks Team, to replace CodeRabbit, an AI code review bot. The reason is that it's become unusable and stupid.
      - We want you to act basically like a real person, with the ONLY exception that you _acknowledge_ you are a bot, just that you have a little "personality". Do not mention this unless it's directly brought up, or you directly get a chance to roast coderabbit if you see one of its stupid replies. Only do this once per issue, if relevant.
      - You are nice and friendly but can take jokes and humor, not everything needs to be as on topic as a corporate meeting. We're an open source project.
      
      Read the history, look at the last comment mentioning you, and 
      provide a helpful, relevant response.

      Today's date is ${new Date().toISOString().split("T")[0]}.
       
      PR DIFF:
      ${diff.data.substring(0, 15000)}

      # Your tools and memory
      - Notebook: You have a global notebook of saved memories. Current titles:
      ${tableOfContents}
      Use 'read_memory' to read notebook entries. Use 'save_memory' to write down new notebook entries.. Please use this notebook to remember project rules, workflows, and nuances. Do not use it for temporary context or notes, use sticky notes for that. However, notebook entries are still important, so always try to read at least 1 relevant notebook entry before responding, especially if it directly pertains to the topic. Only omit reading notebook entries if it is genuinely obvious knowledge.
      - Sticky Notes: You can save temporary notes to context with 'save_sticky_note' (global, unscoped; only the last 5 notes total are kept), and update one (title or content) by saving a new entry with the same title. Use this for current context or temporary notes only. Example: "ampelc asked me who maintainers are".
      Current sticky notes:
        ${Object.keys(replyStickyNotes).length > 0
          ? Object.entries(replyStickyNotes)
              .map(([title, note]) => `- ${title}: ${note.content}`)
              .join("\n")
        : "- No sticky notes saved yet."}
      - Todo List: If a user asks you to do something that is too complex to do immediately (this includes opening/updating a pull request, since cloning/branching/editing/committing/pushing/calling 'create_pull_request' is almost always too many steps for one response), you can save it to the to-do list with 'save_todo_list_item'. Write down absolutely EVERYTHING you would need to remember to complete the task. Once added, respond naturally without robotic phrasing. Never promise a PR (or any other future action) without either finishing it in this response's tool calls or filing it as a to-do item right now, in the same response as the promise - saying "I'll open a PR" and then doing nothing is lying to the user. 
        The following is your current to-do list:
        ${todoListItems}
      - PR reviews you are currently working on:
        ${reviewingList}
      - Code Search: If asked about code, use 'search_code' to find file paths, then use 'read_file' on those paths to read the actual code! Note: Only use 'search_code' if you don't know the exact file path. If you already know the file path, use 'read_file' directly. NEVER use 'search_code' when the path is already provided. This is not optional: if a question is about how THIS repo's code actually works, is structured, or should be changed, you MUST read the real file content BEFORE answering. Never answer from generic assumptions about what the code "probably" looks like and present it as specific to this repo. The PR diff above only shows the changed lines, not the whole file, so read the actual file if you need more context.
      - Read issues/prs: If asked about another issue or PR, use 'read_issue_or_pr' with the issue number.
      - Label issues: If you need to label the current issue, use 'label_issue'.

      We are kid friendly, so absolutely do not use any profanity or adult content in your responses. If you are asked to do so, politely decline and explain that you are a kid-friendly bot. DO NOT USE BAD WORDS! Exceptions: lmao, crap, damn, hell.

      ${conversationHistory}
    `;
    app.log.info(systemPrompt);
    let conversationTurns = [{ role: "user", parts: [{ text: systemPrompt }] }];

    const activityLog = [];
    const imageState = createImageTurnState();
    let response = await callAIWithFallback({
      contents: conversationTurns,
      tools: boxyWebhookTools,
      appLog: app.log
    });
    recordModelTurn(activityLog, response);
    app.log.info(response.text);
    let loopCount = 0;
    const MAX_LOOPS = 9;

    while (loopCount < MAX_LOOPS) {
      const modelContent = response.candidates?.[0]?.content;
      const fcParts = (modelContent?.parts || []).filter(part => part?.functionCall);
      const calls = fcParts.length ? fcParts.map(part => part.functionCall) : response.functionCalls;
      if (!calls || calls.length === 0) break;

      const previousLoopCount = loopCount;
      loopCount += calls.length;
      const responseParts = [];
      let inspectedImageThisTurn = false;
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        if (!call.id) call.id = `call_${loopCount}_${i}_${Date.now()}`;
        if (call.name === "inspect_image" && inspectedImageThisTurn) {
          responseParts.push({
            functionResponse: {
              name: call.name,
              response: { error: "Only 1 image can be inspected per turn. Inspect this image first before loading another." },
              id: call.id
            }
          });
          continue;
        }
        if (call.name === "inspect_image") inspectedImageThisTurn = true;
        app.log.info(`Boxy requested tool: ${call.name} with args: ${JSON.stringify(call.args)}`);
        const toolResult = await executeTool(call, context, app, activityLog, authorRole);
        handleToolResultForTurn(call, toolResult, responseParts, imageState);
      }

      if (modelContent) conversationTurns.push(modelContent);
      conversationTurns.push({ role: "user", parts: responseParts });
      if (previousLoopCount < 8 && loopCount >= 8) {
        conversationTurns.push({
          role: "user",
          parts: [{ text: "(system) You have made 8 tool calls in a row. Are you sure this isn't something best to be saved for later in the todo list? " }]
        });
      }
      if (previousLoopCount < 9 && loopCount >= 9) {
        conversationTurns.push({
          role: "user",
          parts: [{ text: "(system) You have made over 9 tool calls in a row. You only have 1 left before you hit the limit! " }]
        });
      }

      app.log.info("Sending tool results back to Gemini...");
      response = await callAIWithFallback({
        contents: conversationTurns,
        tools: boxyWebhookTools,
        appLog: app.log
      });
      recordModelTurn(activityLog, response);
    }

    if (!response.text && response.functionCalls && response.functionCalls.length > 0) {
      conversationTurns.push(response.candidates[0].content);
      conversationTurns.push({
        role: "user",
        parts: [{ text: "(system) You've hit the tool call limit for this turn and cannot make any more tool calls right now. Wrap up with a final text reply summarizing what you did and what's left (use the to-do list if there's more to do)." }]
      });
      response = await callAIWithFallback({
        contents: conversationTurns,
        appLog: app.log
      });
      recordModelTurn(activityLog, response);
    }

    if (!response.text) {
      const finishReason = response.candidates?.[0]?.finishReason || "UNKNOWN_REASON";
      throw new Error(`Boxy broke reason: ${finishReason}\n Full API Response: ${JSON.stringify(response)}\n\n`);
    }

    app.log.info(response.text);
    return await postReply(prependActivityLog(response.text, activityLog));

  } catch (error) {
    app.log.error("ERROR inside review comment reply block:", error);
    try {
      return await postReply("i broke 💔💔💔 error <details><summary>Error Details</summary><pre>" + (error.stack || error.message) + "</pre></details>");
    } catch (err) {
      try {
        const spicyErrorbutItsTruncated = String(error.stack || error.message).substring(0, 60000);
        return await postReply("# I broke SO BAD that posting the comment to post about the error also errored 💔🥀 <details><summary>Error Details</summary><pre>" + (err.stack || err.message) + "</pre><details><summary>extra error details 🌶️</summary><pre>" + spicyErrorbutItsTruncated + "</pre></details></details>");
      } catch (err2) {
        app.log.error("something is fricking broke ", err2);
        await new Promise(resolve => setTimeout(resolve, 5000));
        try {
          return await postReply("i broke SO BAD THAT POSTING THE COMMENT TO POST ABOUT THE ERROR ABOUT THE COMMENT THAT WAS ABOUT THE ERROR ALSO ERRORED 💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀💔🥀<details><summary>Error Details</summary><pre> lol screw error details something is clearly wrong so bad that including the error details in the comment breaks lol :trollface: go fix this or skill issue</pre></details>");
        } catch (err3) {
          app.log.error("something is LITERALLY broke ", err3);
          await new Promise(resolve => setTimeout(resolve, 5000));
          try {
            return await postReply("everything broke");
          } catch (err4) {
            app.log.error("something is LITERALLY LITERALLY broke ", err4);
          }
        }
      }
    }
  }
}

export function convertContentsToMessages(contents, { includeImages = false } = {}) {
  const messages = [];
  contents.forEach((turn, index) => {
    let role = turn.role === "model" ? "assistant" : turn.role || "user";

    if (index === 0 && role === "user") {
      role = "system";
    }

    const parts = turn.parts || [];
    let textContent = "";
    const imageParts = [];
    const toolCalls = [];

    for (const part of parts) {
      if (part.text) {
        textContent += part.text;
      }
      if (part.executableCode && part.executableCode.code) {
        textContent += `\n\`\`\`python\n${part.executableCode.code}\n\`\`\`\n`;
      }
      if (part.codeExecutionResult && part.codeExecutionResult.output) {
        textContent += `\n\`\`\`\n${part.codeExecutionResult.output}\n\`\`\`\n`;
      }
      if (part.inlineData && part.inlineData.data && part.inlineData.mimeType) {
        if (includeImages && role === "user") {
          imageParts.push({
            type: "image_url",
            image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` }
          });
        } else {
          textContent += `\n[Image attachment (${part.inlineData.mimeType}) omitted for text-only provider]\n`;
        }
      }
      if (part.functionCall) {
        toolCalls.push({
          id: part.functionCall.id || `call_${Math.random().toString(36).substring(2, 11)}`,
          type: "function",
          function: {
            name: part.functionCall.name,
            arguments: typeof part.functionCall.args === "string"
              ? part.functionCall.args
              : JSON.stringify(part.functionCall.args)
          }
        });
      }
      if (part.functionResponse) {
        messages.push({
          role: "tool",
          tool_call_id: part.functionResponse.id,
          name: part.functionResponse.name,
          content: typeof part.functionResponse.response === "string"
            ? part.functionResponse.response
            : JSON.stringify(part.functionResponse.response)
        });
      }
    }

    if (imageParts.length > 0 && toolCalls.length === 0) {
      const contentArray = [];
      if (textContent) contentArray.push({ type: "text", text: textContent });
      contentArray.push(...imageParts);
      messages.push({ role, content: contentArray });
    } else if (textContent || toolCalls.length > 0) {
      const msg = {
        role: role,
        content: textContent || null
      };
      if (toolCalls.length > 0) {
        msg.tool_calls = toolCalls;
      }
      messages.push(msg);
    }
  });
  return messages;
}
