#!/usr/bin/env node

import {execFileSync, spawnSync} from "node:child_process";
import {existsSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname} from "node:path";
import {
  classifyDownstreamPatches,
  KNOWN_PATCH_IDENTITIES,
  validatePatchLedger,
} from "./downstream-patches.mjs";
import {
  advancePatchLedger,
  createSyncReview,
  verifySyncReviewArtifact,
  workflowChangesResolved,
} from "./sync-review.mjs";

const BOT_IDENTITY = {
  GIT_AUTHOR_NAME: "github-actions[bot]",
  GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  GIT_COMMITTER_NAME: "github-actions[bot]",
  GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
};

function git(cwd, args, options = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input: options.input,
    env: options.env,
    maxBuffer: 128 * 1024 * 1024,
  }).trim();
}

function deterministicCommitEnv(cwd, commit) {
  const date = git(cwd, ["show", "-s", "--format=%cI", commit]);
  return {...process.env, ...BOT_IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date};
}

function lines(value) {
  return value.split("\n").filter(Boolean);
}

function patchId(cwd, commit) {
  const patch = git(cwd, ["show", "--pretty=format:", "--binary", commit]);
  if (!patch) return null;
  return git(cwd, ["patch-id", "--stable"], {input: `${patch}\n`}).split(/\s+/)[0] || null;
}

function patchIdCommits(cwd, ref) {
  const result = new Map();
  for (const commit of lines(git(cwd, ["rev-list", "--reverse", "--no-merges", ref]))) {
    const id = patchId(cwd, commit);
    if (id && !result.has(id)) result.set(id, commit);
  }
  return result;
}

function isAncestor(cwd, ancestor, descendant) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(result.stderr || `Cannot compare ${ancestor} with ${descendant}`);
}

function cherryPick(cwd, commit) {
  const parents = git(cwd, ["show", "-s", "--format=%P", commit]).split(/\s+/).filter(Boolean);
  const args = ["cherry-pick", ...(parents.length > 1 ? ["-m", "1"] : []), commit];
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: deterministicCommitEnv(cwd, commit),
  });
  if (result.status === 0) return true;
  spawnSync("git", ["cherry-pick", "--abort"], {cwd, encoding: "utf8", stdio: "pipe"});
  return false;
}

// A copy from an earlier sync can carry the same change on other context, so it has another patch
// id. After a failed pick, this reapplies it without committing: it is redundant only when it merges
// cleanly and leaves the tree unchanged.
function isRedundantPick(cwd, commit) {
  const head = git(cwd, ["rev-parse", "HEAD"]);
  const result = spawnSync("git", ["cherry-pick", "--no-commit", commit], {cwd, encoding: "utf8", stdio: "pipe"});
  const redundant = result.status === 0 && git(cwd, ["write-tree"]) === git(cwd, ["rev-parse", `${head}^{tree}`]);
  spawnSync("git", ["cherry-pick", "--quit"], {cwd, encoding: "utf8", stdio: "pipe"});
  git(cwd, ["reset", "--hard", head]);
  return redundant;
}

// Replay order of the downstream commits. A reviewed adaptation takes the place of its retired
// original (and of the original's retired copies), so fork commits that depend on it still replay
// after it. This holds for a non-ledger adaptation recorded in `downstreamTransitions` and for a
// ledger patch whose `appliedCommit` replaced its retired original.
function downstreamReplayOrder({downstreamCommits, patchIds, ledgerByPatchId, retiredCommits, transitions, ledgerPatches}) {
  const transitionReplacementOf = new Map();
  for (const transition of transitions) {
    if (transition?.action !== "adapt" || !transition.replacementCommit) continue;
    for (const commit of [transition.commit, ...(transition.equivalentCommits ?? [])]) {
      transitionReplacementOf.set(commit, transition.replacementCommit);
    }
  }
  // A ledger adaptation can keep its original's patch id (same change, same context), so ledger
  // replacements do not depend on the retired commit's patch id.
  const ledgerReplacementOf = new Map();
  for (const patch of ledgerPatches) {
    if (!patch.appliedCommit) continue;
    for (const commit of patch.retiredCommits ?? []) ledgerReplacementOf.set(commit, patch.appliedCommit);
  }
  const order = [];
  const placed = new Set();
  for (const [index, commit] of downstreamCommits.entries()) {
    const id = patchIds[index];
    const replacement = ledgerReplacementOf.get(commit) ??
      (id && ledgerByPatchId.has(id) ? undefined : transitionReplacementOf.get(commit));
    if (replacement && retiredCommits.has(commit)) {
      if (!downstreamCommits.includes(replacement)) {
        throw new Error(`Replacement ${replacement} for retired downstream commit ${commit} is not in protected alas`);
      }
      if (!placed.has(replacement)) order.push(replacement);
      placed.add(replacement);
      continue;
    }
    if (placed.has(commit)) continue;
    placed.add(commit);
    order.push(commit);
  }
  return order;
}

function changedPaths(cwd, commit) {
  return lines(git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", commit]));
}

function bindExactAdaptation(cwd, {
  commit,
  patch,
  tagCommit,
  upstreamRef,
  requireExactStableParent = true,
}) {
  const parents = git(cwd, ["show", "-s", "--format=%P", commit]).split(/\s+/).filter(Boolean);
  if (parents.length !== 1) {
    throw new Error(`Adaptation commit ${commit} for ${patch.name} must have exactly one parent`);
  }
  if (requireExactStableParent) {
    // An adaptation either descends directly from the exact stable tag or is stacked on the exact
    // candidate commit it is applied to. The candidate is rebuilt deterministically, so a stacked
    // adaptation only binds when every earlier replay reproduces the same parent commit.
    const mergeBase = git(cwd, ["merge-base", commit, upstreamRef]);
    const candidateHead = git(cwd, ["rev-parse", "HEAD"]);
    if (mergeBase !== tagCommit || (parents[0] !== tagCommit && parents[0] !== candidateHead)) {
      throw new Error(`Adaptation commit ${commit} for ${patch.name} must directly descend from exact stable ${tagCommit} or from exact candidate commit ${candidateHead}`);
    }
  } else if (isAncestor(cwd, commit, upstreamRef)) {
    throw new Error(`Authenticated patch commit ${commit} for ${patch.name} is already contained in upstream`);
  }
  const allowedPaths = new Set([...patch.files, ...patch.tests]);
  const paths = changedPaths(cwd, commit);
  const unexpected = paths.filter((path) => !allowedPaths.has(path));
  if (paths.length === 0 || unexpected.length > 0 || !paths.some((path) => patch.files.includes(path))) {
    throw new Error(`Adaptation commit ${commit} for ${patch.name} has unproven tree effect: ${unexpected.join(", ") || "no declared patch file changed"}`);
  }
  const currentHead = git(cwd, ["rev-parse", "HEAD"]);
  const result = spawnSync("git", ["cherry-pick", "--no-commit", commit], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (result.status !== 0) {
    spawnSync("git", ["cherry-pick", "--abort"], {cwd, encoding: "utf8", stdio: "pipe"});
    spawnSync("git", ["reset", "--hard", currentHead], {cwd, encoding: "utf8", stdio: "pipe"});
    return false;
  }
  const tree = git(cwd, ["write-tree"]);
  const currentTree = git(cwd, ["rev-parse", `${currentHead}^{tree}`]);
  if (tree === currentTree) {
    git(cwd, ["reset", "--hard", currentHead]);
    throw new Error(`Adaptation commit ${commit} for ${patch.name} has no independently applied tree effect`);
  }
  const boundCommit = git(cwd, [
    "commit-tree", tree,
    "-p", currentHead,
    "-p", commit,
    "-m", `chore: bind exact adaptation ${commit.slice(0, 12)} for ${patch.name}`,
  ], {env: deterministicCommitEnv(cwd, commit)});
  git(cwd, ["reset", "--hard", boundCommit]);
  if (!isAncestor(cwd, commit, boundCommit) || git(cwd, ["rev-parse", `${boundCommit}^{tree}`]) !== tree) {
    throw new Error(`Adaptation commit ${commit} for ${patch.name} was not bound exactly into the candidate`);
  }
  return true;
}

function commitsBetween(cwd, base, head) {
  return lines(git(cwd, ["rev-list", "--reverse", "--no-merges", `${base}..${head}`]));
}

function tagName(ref) {
  const name = String(ref).split("/").at(-1);
  if (!/^v\d+\.\d+\.\d+$/.test(name)) throw new Error(`Cannot derive stable tag name from ${ref}`);
  return name;
}

function readReviewAtRef(cwd, ref, reviewPath) {
  const result = spawnSync("git", ["show", `${ref}:${reviewPath}`], {cwd, encoding: "utf8", stdio: "pipe"});
  if (result.status !== 0) return null;
  return JSON.parse(result.stdout);
}

function writeSyncArtifacts(cwd, reviewPath, review, ledgerPath, ledger) {
  let changed = false;
  for (const [path, value] of [[reviewPath, review], [ledgerPath, ledger]]) {
    const fullPath = `${cwd}/${path}`;
    mkdirSync(dirname(fullPath), {recursive: true});
    const contents = `${JSON.stringify(value, null, 2)}\n`;
    if (!existsSync(fullPath) || readFileSync(fullPath, "utf8") !== contents) {
      writeFileSync(fullPath, contents);
      git(cwd, ["add", path]);
      changed = true;
    }
  }
  if (!changed) return false;
  git(cwd, ["commit", "-m", `chore: record sync review ${review.toTag}`], {
    env: deterministicCommitEnv(cwd, review.toCommit),
  });
  return true;
}

function isGeneratedReviewCommit(cwd, commit, reviewPath, toTag) {
  const subject = git(cwd, ["show", "-s", "--format=%s", commit]);
  const paths = lines(git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", commit]));
  return subject === `chore: record sync review ${toTag}` &&
    paths.length === 1 && paths[0] === reviewPath;
}

function isReviewOnlyCommit(cwd, commit, reviewPath, ledgerPath) {
  const paths = lines(git(cwd, ["diff", "--name-only", `${commit}^1`, commit]));
  const allowed = new Set([reviewPath, ledgerPath]);
  return paths.length > 0 && paths.every((path) => allowed.has(path));
}

function commitSummary(cwd, commit) {
  const parents = git(cwd, ["show", "-s", "--format=%P", commit]).split(/\s+/).filter(Boolean);
  return {
    commit,
    subject: git(cwd, ["show", "-s", "--format=%s", commit]),
    constituentCommits: parents.length > 1
      ? lines(git(cwd, ["rev-list", "--reverse", `${commit}^2`, "--not", `${commit}^1`]))
      : [],
  };
}

function isGeneratedIntegrationMerge(cwd, commit, alasRef, upstreamRef, targetCommit) {
  const subject = git(cwd, ["show", "-s", "--format=%s", commit]);
  const parents = git(cwd, ["show", "-s", "--format=%P", commit]).split(/\s+/);
  if (subject !== `chore: integrate exact upstream ${targetCommit.slice(0, 12)}` ||
      parents.length < 2 || parents.length > 3) return false;
  if (parents.length === 3 &&
      (parents[2] === parents[0] || !isAncestor(cwd, parents[0], parents[2]))) return false;
  const alasCommit = git(cwd, ["rev-parse", `${alasRef}^{commit}`]);
  const mergeTree = git(cwd, ["rev-parse", `${commit}^{tree}`]);
  const exactTree = git(cwd, ["rev-parse", `${parents[1]}^{tree}`]);
  return parents[0] === alasCommit && mergeTree === exactTree &&
    git(cwd, ["merge-base", commit, upstreamRef]) === targetCommit;
}

function isGeneratedPatchBinding(cwd, commit) {
  const parents = git(cwd, ["show", "-s", "--format=%P", commit]).split(/\s+/).filter(Boolean);
  if (parents.length !== 2) return false;
  const subject = git(cwd, ["show", "-s", "--format=%s", commit]);
  const subjectPrefix = `chore: bind exact adaptation ${parents[1].slice(0, 12)} for `;
  if (!subject.startsWith(subjectPrefix) || subject.length === subjectPrefix.length ||
      isAncestor(cwd, parents[1], parents[0])) return false;
  const boundPaths = lines(git(cwd, ["diff", "--name-only", parents[0], commit])).sort();
  const exactPaths = changedPaths(cwd, parents[1]).sort();
  if (boundPaths.length === 0 || JSON.stringify(boundPaths) !== JSON.stringify(exactPaths)) return false;
  const exactParents = git(cwd, ["show", "-s", "--format=%P", parents[1]]).split(/\s+/).filter(Boolean);
  if (exactParents.length !== 1) return false;
  const reconstructed = spawnSync("git", [
    "merge-tree", "--write-tree", "--merge-base", exactParents[0], parents[0], parents[1],
  ], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (reconstructed.status !== 0) return false;
  const reconstructedTree = lines(reconstructed.stdout)[0];
  return reconstructedTree === git(cwd, ["rev-parse", `${commit}^{tree}`]);
}

function discoverCanonicalCandidates({
  cwd,
  canonicalRef,
  alasRef,
  upstreamRef,
  targetCommit,
  reviewPath,
  ledgerPath,
  seen = new Set(),
}) {
  const result = [];
  const commits = lines(git(cwd, [
    "rev-list", "--reverse", "--first-parent", canonicalRef, "--not", alasRef, upstreamRef,
  ]));
  for (const commit of commits) {
    if (seen.has(commit)) continue;
    seen.add(commit);
    if (isGeneratedIntegrationMerge(cwd, commit, alasRef, upstreamRef, targetCommit)) {
      const parents = git(cwd, ["show", "-s", "--format=%P", commit]).split(/\s+/).filter(Boolean);
      if (parents[2]) {
        result.push(...discoverCanonicalCandidates({
          cwd,
          canonicalRef: parents[2],
          alasRef,
          upstreamRef,
          targetCommit,
          reviewPath,
          ledgerPath,
          seen,
        }));
      }
      continue;
    }
    if (isGeneratedPatchBinding(cwd, commit)) continue;
    if (isReviewOnlyCommit(cwd, commit, reviewPath, ledgerPath)) continue;
    result.push(commit);
  }
  return result;
}

export function discoverCanonicalPreservedCommits(options) {
  return discoverCanonicalCandidates(options).map((commit) => commitSummary(options.cwd, commit));
}

/**
 * Returns the canonical sync head that can contribute preserved commits, or null.
 *
 * A rerun finds the canonical branch at its own generated integration merge, possibly followed by
 * maintainer commits that only edit the review or ledger artifacts. Neither contributes preserved
 * commits: the integration merge is regenerated, and review-only edits are read as the previous
 * review. Recording such a head as the integration provenance parent would make every rerun write a
 * new review and therefore a new candidate. Skipping them makes an unchanged rerun reproduce the
 * same integration commit.
 */
export function effectiveCanonicalHead({
  cwd,
  canonicalRef,
  alasRef,
  upstreamRef,
  targetCommit,
  reviewPath,
  ledgerPath,
}) {
  let commit = git(cwd, ["rev-parse", `${canonicalRef}^{commit}`]);
  const seen = new Set();
  while (commit && !seen.has(commit)) {
    seen.add(commit);
    if (isAncestor(cwd, commit, alasRef) || isAncestor(cwd, commit, upstreamRef)) return null;
    const parents = git(cwd, ["show", "-s", "--format=%P", commit]).split(/\s+/).filter(Boolean);
    if (isGeneratedIntegrationMerge(cwd, commit, alasRef, upstreamRef, targetCommit)) {
      commit = parents[2] ?? null;
      continue;
    }
    if (parents.length === 1 && isReviewOnlyCommit(cwd, commit, reviewPath, ledgerPath)) {
      commit = parents[0];
      continue;
    }
    return commit;
  }
  return null;
}

function restoreWorkflowTree(cwd, alasRef, targetCommit) {
  const remove = spawnSync("git", ["rm", "-r", "--ignore-unmatch", ".github/workflows"], {
    cwd, encoding: "utf8", stdio: "pipe",
  });
  if (remove.status !== 0) throw new Error(remove.stderr || "Cannot clear candidate workflow tree");
  const tree = git(cwd, ["ls-tree", "-d", "--name-only", alasRef, ".github/workflows"]);
  if (tree) git(cwd, ["checkout", alasRef, "--", ".github/workflows"]);
  const changed = spawnSync("git", ["diff", "--cached", "--quiet", "--", ".github/workflows"], {
    cwd, encoding: "utf8", stdio: "pipe",
  });
  if (changed.status === 1) {
    git(cwd, ["commit", "-m", "chore: retain downstream workflows for review"], {
      env: deterministicCommitEnv(cwd, targetCommit),
    });
  }
  else if (changed.status !== 0) throw new Error(changed.stderr || "Cannot inspect candidate workflow tree");
}

function workflowTree(cwd, ref) {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}:.github/workflows`], {
    cwd, encoding: "utf8", stdio: "pipe",
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function pathExists(cwd, ref, path) {
  return spawnSync("git", ["cat-file", "-e", `${ref}:${path}`], {cwd, encoding: "utf8", stdio: "pipe"}).status === 0;
}

/**
 * Returns the stable workflow delta and the paths in it that the fork owns.
 *
 * A fork-owned workflow exists on protected alas but not in the previous stable tag (for example
 * publish-alas.yml or sync-upstream.yml). An upstream change to such a path can never be accepted by
 * review: the candidate always keeps the fork's own workflows.
 */
export function upstreamWorkflowDelta({cwd, baseRef, tagRef, alasRef}) {
  const workflowChanges = lines(git(cwd, ["diff", "--name-only", baseRef, tagRef, "--", ".github/workflows"]));
  const forkWorkflowChanges = workflowChanges
    .filter((path) => pathExists(cwd, alasRef, path) && !pathExists(cwd, baseRef, path));
  return {workflowChanges, forkWorkflowChanges};
}

function downstreamCommitIdentities({
  cwd,
  entries,
  downstreamCommits,
  replayOrder,
  patchIds,
  ledgerByPatchId,
  ledgerCommits,
  retiredCommits,
  upstreamPatchIds,
}) {
  const identities = [];
  const invalid = [];
  const seen = new Set();
  for (const entry of entries) {
    const commit = entry?.commit;
    const index = downstreamCommits.indexOf(commit);
    const id = index >= 0 ? patchIds[index] : null;
    let reason = null;
    if (seen.has(commit)) reason = "listed more than once";
    else if (index < 0) reason = "not a downstream commit of protected alas";
    else if (!id) reason = "has no patch";
    else if (ledgerCommits.has(commit) || ledgerByPatchId.has(id)) reason = "is a ledger patch commit";
    else if (retiredCommits.has(commit)) reason = "is retired";
    else if (upstreamPatchIds.has(id)) reason = "is equivalent to an upstream commit";
    else if (replayOrder.find((candidate) =>
      patchIds[downstreamCommits.indexOf(candidate)] === id && !retiredCommits.has(candidate)) !== commit) {
      reason = "is not the first replayed copy of its patch";
    }
    seen.add(commit);
    if (reason) {
      invalid.push({commit: commit ?? null, reason});
      continue;
    }
    identities.push({
      commit,
      subject: git(cwd, ["show", "-s", "--format=%s", commit]),
      patchId: id,
      equivalentCommits: downstreamCommits.filter((candidate, position) =>
        position !== index && patchIds[position] === id && !retiredCommits.has(candidate)),
    });
  }
  return {identities, invalid};
}

function assertContaminationContained(cwd, alasRef, upstreamRef, tagCommit) {
  const mergeBases = lines(git(cwd, ["merge-base", "--all", alasRef, upstreamRef]));
  const uncontained = mergeBases.filter((base) => !isAncestor(cwd, base, tagCommit));
  if (uncontained.length > 0) {
    throw new Error(`Upstream contamination not contained by target stable tag ${tagCommit}: ${uncontained.join(", ")}`);
  }
  return mergeBases;
}

function createIntegrationMerge(cwd, {
  branch,
  alasRef,
  exactCandidateCommit,
  tagCommit,
  upstreamRef,
  canonicalHead = null,
}) {
  const alasCommit = git(cwd, ["rev-parse", `${alasRef}^{commit}`]);
  const tree = git(cwd, ["rev-parse", `${exactCandidateCommit}^{tree}`]);
  const parents = ["-p", alasCommit, "-p", exactCandidateCommit];
  if (canonicalHead && canonicalHead !== alasCommit && canonicalHead !== exactCandidateCommit) {
    parents.push("-p", canonicalHead);
  }
  const integrationCommit = git(cwd, [
    "commit-tree", tree, ...parents, "-m", `chore: integrate exact upstream ${tagCommit.slice(0, 12)}`,
  ], {env: deterministicCommitEnv(cwd, tagCommit)});
  git(cwd, ["update-ref", `refs/heads/${branch}`, integrationCommit]);
  git(cwd, ["checkout", branch]);
  const integrationMergeBases = lines(git(cwd, ["merge-base", "--all", integrationCommit, upstreamRef]));
  if (integrationMergeBases.length !== 1 || integrationMergeBases[0] !== tagCommit) {
    throw new Error(`Integration merge-base with upstream main must be exactly ${tagCommit}, got ${integrationMergeBases.join(", ")}`);
  }
  const exactTree = git(cwd, ["rev-parse", `${exactCandidateCommit}^{tree}`]);
  const integrationTree = git(cwd, ["rev-parse", `${integrationCommit}^{tree}`]);
  if (integrationTree !== exactTree) {
    throw new Error(`Integration tree ${integrationTree} does not match exact candidate tree ${exactTree}`);
  }
  return integrationCommit;
}

export function buildSyncCandidate({
  cwd,
  tagRef,
  baseRef,
  upstreamRef,
  alasRef,
  branch,
  syncRefs = [],
  canonicalSyncRef = null,
  reviewOverride = null,
  ledger,
  expectedPatchIdentities = KNOWN_PATCH_IDENTITIES,
  fromTag = tagName(baseRef),
  toTag = tagName(tagRef),
  reviewPath = "docs/alas-sync-review.json",
  ledgerPath = "docs/alas-downstream-patches.json",
}) {
  validatePatchLedger(ledger, {expectedPatchIdentities});
  if (ledger.baseTag !== fromTag) {
    throw new Error(`Patch ledger baseTag ${ledger.baseTag} does not match sync fromTag ${fromTag}`);
  }
  const tagCommit = git(cwd, ["rev-parse", `${tagRef}^{commit}`]);
  const previousMergeBases = assertContaminationContained(cwd, alasRef, upstreamRef, tagCommit);
  const classifications = classifyDownstreamPatches({
    cwd,
    ledger,
    baseRef,
    targetRef: tagRef,
    expectedPatchIdentities,
  });
  const ledgerByPatchId = new Map(classifications.filter((patch) => patch.patchId)
    .map((patch) => [patch.patchId, patch]));
  const retiredCommits = new Set([
    ...(ledger.retiredCommits ?? []),
    ...ledger.patches.flatMap((patch) => patch.retiredCommits ?? []),
  ]);
  const targetPatchIds = patchIdCommits(cwd, tagRef);
  const upstreamPatchIds = patchIdCommits(cwd, upstreamRef);
  const downstreamCommits = commitsBetween(cwd, upstreamRef, alasRef);
  const downstreamCommitPatchIds = downstreamCommits.map((commit) => patchId(cwd, commit));
  const downstreamPatchIds = new Set(downstreamCommitPatchIds.filter(Boolean));
  let preserved = [];
  const preservedPatchIds = new Set();
  const syncHeads = [];
  const staleSyncHeads = [];
  const unsupportedMergeCommits = [];
  const canonicalRef = canonicalSyncRef ?? `origin/${branch}`;
  let canonicalHead = null;
  let canonicalSourceHead = null;
  let previousReview = reviewOverride;

  for (const ref of syncRefs) {
    const head = git(cwd, ["rev-parse", `${ref}^{commit}`]);
    syncHeads.push({ref, head});
    const commits = commitsBetween(cwd, alasRef, ref).filter((commit) => !isAncestor(cwd, commit, upstreamRef));
    if (ref !== canonicalRef && ref !== branch) {
      staleSyncHeads.push({ref, head, commits});
      continue;
    }
    const effectiveHead = effectiveCanonicalHead({
      cwd,
      canonicalRef: ref,
      alasRef,
      upstreamRef,
      targetCommit: tagCommit,
      reviewPath,
      ledgerPath,
    });
    canonicalSourceHead = effectiveHead;
    canonicalHead = effectiveHead;
    for (const merge of lines(git(cwd, ["rev-list", "--reverse", "--merges", `${alasRef}..${ref}`]))) {
      if (!isGeneratedIntegrationMerge(cwd, merge, alasRef, upstreamRef, tagCommit) &&
          !isGeneratedPatchBinding(cwd, merge)) {
        unsupportedMergeCommits.push(merge);
      }
    }
    previousReview ??= readReviewAtRef(cwd, ref, reviewPath);
    preserved = effectiveHead ? discoverCanonicalPreservedCommits({
      cwd,
      canonicalRef: effectiveHead,
      alasRef,
      upstreamRef,
      targetCommit: tagCommit,
      reviewPath,
      ledgerPath,
    }) : [];
    preserved = preserved.filter((entry) => {
      const id = patchId(cwd, entry.commit);
      if (id && (downstreamPatchIds.has(id) || preservedPatchIds.has(id))) return false;
      if (id) preservedPatchIds.add(id);
      return true;
    });
  }

  previousReview ??= readReviewAtRef(cwd, alasRef, reviewPath);
  const {workflowChanges, forkWorkflowChanges} = upstreamWorkflowDelta({cwd, baseRef, tagRef, alasRef});
  // Non-ledger downstream adaptations exist only as explicit entries of the review for this exact
  // transition. Each identity is recomputed here; an entry that does not name the first replayed
  // copy of a non-ledger, non-retired, non-upstream downstream commit is rejected.
  const reviewedDownstream = previousReview?.schemaVersion === 2 &&
    previousReview.fromTag === fromTag && previousReview.toTag === toTag &&
    previousReview.toCommit === tagCommit && Array.isArray(previousReview.downstreamCommits)
    ? previousReview.downstreamCommits
    : [];
  // A reviewed adaptation takes the place of its retired original, so the first replayed copy of a
  // patch is the first one in this order, not in `rev-list` order.
  const replayOrder = downstreamReplayOrder({
    downstreamCommits,
    patchIds: downstreamCommitPatchIds,
    ledgerByPatchId,
    retiredCommits,
    transitions: ledger.downstreamTransitions ?? [],
    ledgerPatches: ledger.patches,
  });
  const {identities: downstreamIdentities, invalid: invalidDownstreamCommits} = downstreamCommitIdentities({
    cwd,
    entries: reviewedDownstream,
    downstreamCommits,
    replayOrder,
    patchIds: downstreamCommitPatchIds,
    ledgerByPatchId,
    ledgerCommits: new Set(classifications.flatMap((patch) => [patch.originalCommit, patch.commit])),
    retiredCommits,
    upstreamPatchIds,
  });
  const syncReview = createSyncReview({
    fromTag,
    toTag,
    toCommit: tagCommit,
    classifications,
    canonicalHead,
    preservedCommits: preserved,
    downstreamCommits: downstreamIdentities,
    workflowChanges,
    previousReview,
  });
  let syncReviewError = null;
  try {
    verifySyncReviewArtifact({
      review: syncReview,
      fromTag,
      toTag,
      toCommit: tagCommit,
      classifications,
      canonicalHead,
      preservedCommits: preserved,
      workflowChanges,
    });
  } catch (error) {
    syncReviewError = error.message;
  }
  const reviewByName = new Map(syncReview.patches.map((patch) => [patch.name, patch]));
  const preservedReviewByCommit = new Map(syncReview.preservedCommits.map((entry) => [entry.commit, entry]));
  const downstreamReviewByCommit = new Map((syncReview.downstreamCommits ?? []).map((entry) => [entry.commit, entry]));

  const exactBranch = `${branch}-exact`;
  git(cwd, ["checkout", "-B", exactBranch, tagCommit]);
  const appliedPatches = [];
  const appliedAdaptations = [];
  const appliedDownstreamCommits = [];
  const appliedSyncCommits = [];
  const appliedPreservedAdaptations = [];
  const appliedDownstreamAdaptations = [];
  const excludedUpstreamEquivalents = [];
  const excludedUpstreamLaterEquivalents = [];
  const excludedCanonicalUpstreamEquivalents = [];
  const excludedCanonicalUpstreamLaterEquivalents = [];
  const conflicts = [];
  const seenLedgerPatches = new Set();
  const seenNonLedgerPatchIds = new Set();
  const redundantDownstreamCommits = [];
  const patchIdByCommit = new Map(downstreamCommits.map((commit, index) => [commit, downstreamCommitPatchIds[index]]));
  for (const commit of replayOrder) {
    const id = patchIdByCommit.get(commit);
    const matchingPatch = id ? ledgerByPatchId.get(id) : undefined;
    if (matchingPatch && commit !== matchingPatch.commit) continue;
    const patch = matchingPatch;
    if (retiredCommits.has(commit) && !patch) continue;
    if (patch) {
      seenLedgerPatches.add(patch.name);
      const resolution = reviewByName.get(patch.name)?.resolution;
      if (resolution?.action === "drop") continue;
      if (resolution?.action === "adapt") {
        if (!bindExactAdaptation(cwd, {
          commit: resolution.commit,
          patch,
          tagCommit,
          upstreamRef,
        })) {
          conflicts.push({commit: resolution.commit, kind: "adaptation", patch: patch.name});
          break;
        }
        appliedDownstreamCommits.push(resolution.commit);
        appliedPatches.push(patch.name);
        appliedAdaptations.push({patch: patch.name, commit: resolution.commit});
        continue;
      }
      if (resolution?.action === "retain") {
        if (!bindExactAdaptation(cwd, {
          commit: patch.commit,
          patch,
          tagCommit,
          upstreamRef,
          requireExactStableParent: false,
        })) {
          conflicts.push({commit: patch.commit, kind: "retained-patch", patch: patch.name});
          break;
        }
        appliedDownstreamCommits.push(patch.commit);
        appliedPatches.push(patch.name);
        continue;
      }
      if (patch.classification !== "unaffected") continue;
    } else if (id && upstreamPatchIds.has(id)) {
      const equivalent = {commit, upstreamCommit: upstreamPatchIds.get(id)};
      if (targetPatchIds.has(id)) excludedUpstreamEquivalents.push(equivalent);
      else excludedUpstreamLaterEquivalents.push(equivalent);
      continue;
    }
    if (!patch && id && seenNonLedgerPatchIds.has(id)) continue;
    const downstreamResolution = patch ? undefined : downstreamReviewByCommit.get(commit)?.resolution;
    if (downstreamResolution?.action === "adapt") {
      // Bound exactly like a ledger adaptation: single parent equal to the exact tag or the exact
      // candidate commit at this replay point, merge-base equal to the tag, and only the original
      // commit's paths changed.
      if (!bindExactAdaptation(cwd, {
        commit: downstreamResolution.commit,
        patch: {name: `downstream commit ${commit}`, files: changedPaths(cwd, commit), tests: []},
        tagCommit,
        upstreamRef,
      })) {
        conflicts.push({commit: downstreamResolution.commit, kind: "downstream-adaptation"});
        break;
      }
      appliedDownstreamCommits.push(downstreamResolution.commit);
      appliedDownstreamAdaptations.push({commit, replacementCommit: downstreamResolution.commit});
      seenNonLedgerPatchIds.add(id);
      continue;
    }
    if (!cherryPick(cwd, commit)) {
      if (!patch && isRedundantPick(cwd, commit)) {
        redundantDownstreamCommits.push(commit);
        if (id) seenNonLedgerPatchIds.add(id);
        continue;
      }
      conflicts.push({commit, kind: "downstream", ...(patch ? {patch: patch.name} : {})});
      break;
    }
    appliedDownstreamCommits.push(commit);
    if (patch) appliedPatches.push(patch.name);
    else if (id) seenNonLedgerPatchIds.add(id);
  }
  if (conflicts.length === 0) {
    for (const entry of preserved) {
      const commit = entry.commit;
      const id = patchId(cwd, commit);
      const patch = id ? ledgerByPatchId.get(id) : undefined;
      if (retiredCommits.has(commit) && !patch) continue;
      if (patch) {
        seenLedgerPatches.add(patch.name);
        if (patch.classification !== "unaffected" &&
            reviewByName.get(patch.name)?.resolution?.action !== "retain") continue;
      } else if (id && upstreamPatchIds.has(id)) {
        const equivalent = {commit, upstreamCommit: upstreamPatchIds.get(id)};
        if (targetPatchIds.has(id)) excludedCanonicalUpstreamEquivalents.push(equivalent);
        else excludedCanonicalUpstreamLaterEquivalents.push(equivalent);
        continue;
      }
      const resolution = preservedReviewByCommit.get(commit)?.resolution;
      if (resolution?.action === "drop") continue;
      if (resolution?.action === "adapt") {
        const preservedFiles = changedPaths(cwd, commit);
        if (!bindExactAdaptation(cwd, {
          commit: resolution.commit,
          patch: {
            name: `preserved canonical commit ${commit}`,
            files: preservedFiles,
            tests: [],
          },
          tagCommit,
          upstreamRef,
        })) {
          conflicts.push({commit: resolution.commit, kind: "canonical-sync-adaptation"});
          break;
        }
        appliedSyncCommits.push(resolution.commit);
        appliedPreservedAdaptations.push({commit, replacementCommit: resolution.commit});
        continue;
      }
      if (!cherryPick(cwd, commit)) {
        conflicts.push({commit, kind: "canonical-sync-review", ...(patch ? {patch: patch.name} : {})});
        break;
      }
      appliedSyncCommits.push(commit);
    }
  }
  const unappliedDownstreamAdaptations = (syncReview.downstreamCommits ?? [])
    .filter((entry) => !appliedDownstreamAdaptations.some(({commit}) => commit === entry.commit))
    .map((entry) => entry.commit);
  const missingLedgerPatches = classifications
    .filter((patch) => ["retain", "adapt"].includes(reviewByName.get(patch.name)?.resolution?.action) &&
      !seenLedgerPatches.has(patch.name))
    .map((patch) => patch.name);

  // The fork's own workflow tree must survive the candidate unchanged; reviewed acceptance never
  // imports an upstream workflow edit. Without a stable workflow delta the replay can still diverge:
  // an alas commit that mirrors an upstream workflow commit is excluded as upstream-equivalent while an
  // older review-only retention commit, which pinned the previous value over it, still replays.
  if (workflowChanges.length > 0 || workflowTree(cwd, "HEAD") !== workflowTree(cwd, alasRef)) {
    restoreWorkflowTree(cwd, alasRef, tagCommit);
  }
  const workflowTreeMatchesAlas = workflowTree(cwd, "HEAD") === workflowTree(cwd, alasRef);
  const workflowChangesAccepted = workflowChanges.length > 0 &&
    forkWorkflowChanges.length === 0 && workflowTreeMatchesAlas &&
    workflowChangesResolved(syncReview, workflowChanges);
  const advancedLedger = syncReviewError || conflicts.length > 0 || missingLedgerPatches.length > 0 ||
      invalidDownstreamCommits.length > 0 || unappliedDownstreamAdaptations.length > 0
    ? ledger
    : advancePatchLedger({ledger, review: syncReview});
  writeSyncArtifacts(cwd, reviewPath, syncReview, ledgerPath, advancedLedger);
  const exactCandidateCommit = git(cwd, ["rev-parse", "HEAD"]);
  const exactMergeBase = git(cwd, ["merge-base", exactCandidateCommit, upstreamRef]);
  if (exactMergeBase !== tagCommit) {
    throw new Error(`Exact candidate merge-base ${exactMergeBase} is not stable tag ${tagCommit}`);
  }
  const integrationCommit = createIntegrationMerge(cwd, {
    branch,
    alasRef,
    exactCandidateCommit,
    tagCommit,
    upstreamRef,
    canonicalHead: canonicalSourceHead,
  });

  const manualReviewReasons = [];
  if (syncReviewError) manualReviewReasons.push("sync-review-unresolved");
  if (workflowChanges.length > 0 && !workflowChangesAccepted) manualReviewReasons.push("upstream-workflow-changes");
  if (forkWorkflowChanges.length > 0) manualReviewReasons.push("upstream-fork-workflow-changes");
  if (!workflowTreeMatchesAlas) manualReviewReasons.push("candidate-workflows-differ-from-alas");
  if (invalidDownstreamCommits.length > 0) manualReviewReasons.push("invalid-downstream-adaptations");
  if (unappliedDownstreamAdaptations.length > 0) manualReviewReasons.push("unapplied-downstream-adaptations");
  if (conflicts.length > 0) manualReviewReasons.push("cherry-pick-conflicts");
  if (missingLedgerPatches.length > 0) manualReviewReasons.push("missing-ledger-patches");
  if (unsupportedMergeCommits.length > 0) manualReviewReasons.push("canonical-sync-merge-commits");
  if (appliedSyncCommits.length > 0 && syncReviewError) {
    manualReviewReasons.push("preserved-canonical-sync-commits");
  }
  if (excludedCanonicalUpstreamEquivalents.length > 0) {
    manualReviewReasons.push("excluded-canonical-sync-upstream-equivalents");
  }
  if (excludedCanonicalUpstreamLaterEquivalents.length > 0) {
    manualReviewReasons.push("excluded-canonical-sync-upstream-later-equivalents");
  }

  return {
    tagCommit,
    exactBranch,
    exactCandidateCommit,
    integrationCommit,
    candidateCommit: integrationCommit,
    previousMergeBases,
    classifications,
    appliedPatches,
    appliedAdaptations,
    appliedDownstreamCommits,
    redundantDownstreamCommits,
    excludedUpstreamEquivalents,
    excludedUpstreamLaterEquivalents,
    excludedCanonicalUpstreamEquivalents,
    excludedCanonicalUpstreamLaterEquivalents,
    syncReview,
    advancedLedger,
    canonicalHead,
    canonicalSourceHead,
    syncReviewError,
    missingLedgerPatches,
    preservedSyncCommits: appliedSyncCommits,
    appliedPreservedAdaptations,
    appliedDownstreamAdaptations,
    invalidDownstreamCommits,
    unappliedDownstreamAdaptations,
    syncHeads,
    staleSyncHeads,
    workflowChanges,
    forkWorkflowChanges,
    acceptedWorkflowChanges: workflowChangesAccepted ? [...workflowChanges] : [],
    conflicts,
    unsupportedMergeCommits,
    manualReviewReasons,
    manualReview: manualReviewReasons.length > 0,
  };
}

export function verifyRemoteSyncHeads({cwd, syncHeads, remote = "origin"}) {
  return syncHeads.flatMap(({ref, head: expected}) => {
    const prefix = `${remote}/`;
    if (!ref.startsWith(prefix)) throw new Error(`sync ref must start with ${prefix}: ${ref}`);
    const branch = ref.slice(prefix.length);
    const output = git(cwd, ["ls-remote", "--heads", remote, `refs/heads/${branch}`]);
    const actual = output.split(/\s+/)[0] || null;
    return actual === expected ? [] : [{branch, expected, actual}];
  });
}

export function pushSyncCandidate({cwd, branch, expectedRemoteSha = "", remote = "origin", ref = "HEAD"}) {
  if (branch === "alas" || branch === "refs/heads/alas") {
    throw new Error("Refusing to push a sync candidate directly to protected alas");
  }
  if (!branch.startsWith("sync/")) {
    throw new Error(`Refusing to force-update branch outside the owned sync namespace: ${branch}`);
  }
  const lease = `--force-with-lease=refs/heads/${branch}:${expectedRemoteSha}`;
  try {
    git(cwd, ["push", lease, remote, `${ref}:refs/heads/${branch}`]);
  } catch (error) {
    throw new Error(String(error.stderr || error.message));
  }
  return git(cwd, ["rev-parse", ref]);
}
