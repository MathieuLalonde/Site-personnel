/**
 * Sync size:* and dependencies labels on PRs (T3 pr-size scheme).
 * Runs in the CI job (not a separate workflow) to avoid an extra billed runner.
 * @see https://github.com/pingdotgg/t3code/blob/main/.github/workflows/pr-size.yml
 */
const { execFileSync } = require('node:child_process');

module.exports = async ({ github, core, context }) => {
const issueNumber = context.payload.pull_request.number;
const baseSha = context.payload.pull_request.base.sha;
const headSha = context.payload.pull_request.head.sha;
const prRepo = context.payload.pull_request.head.repo.full_name;
const thisRepo = `${context.repo.owner}/${context.repo.repo}`;

if (prRepo !== thisRepo) {
  core.info(
    `Skipping PR labels: head repo ${prRepo} is not ${thisRepo} (fork PR token cannot write labels).`,
  );
  return;
}

const managedDefinitions = [
  { name: 'size:XS', color: '0e8a16', description: '0–9 effective changed lines (test paths excluded when mixed).' },
  { name: 'size:S', color: '5ebd3e', description: '10–29 effective changed lines (test paths excluded when mixed).' },
  { name: 'size:M', color: 'fbca04', description: '30–99 effective changed lines (test paths excluded when mixed).' },
  { name: 'size:L', color: 'fe7d37', description: '100–499 effective changed lines (test paths excluded when mixed).' },
  { name: 'size:XL', color: 'd93f0b', description: '500–999 effective changed lines (test paths excluded when mixed).' },
  { name: 'size:XXL', color: 'b60205', description: '1,000+ effective changed lines (test paths excluded when mixed).' },
  {
    name: 'dependencies',
    color: '0366d6',
    description: 'package.json or package-lock.json changed.',
  },
];

const sizeNames = new Set(
  managedDefinitions.filter(d => d.name.startsWith('size:')).map(d => d.name),
);

for (const label of managedDefinitions) {
  try {
    const { data: existing } = await github.rest.issues.getLabel({
      owner: context.repo.owner,
      repo: context.repo.repo,
      name: label.name,
    });
    if (existing.color !== label.color || (existing.description ?? '') !== label.description) {
      await github.rest.issues.updateLabel({
        owner: context.repo.owner,
        repo: context.repo.repo,
        name: label.name,
        color: label.color,
        description: label.description,
      });
    }
  }
  catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    try {
      await github.rest.issues.createLabel({
        owner: context.repo.owner,
        repo: context.repo.repo,
        name: label.name,
        color: label.color,
        description: label.description,
      });
    }
    catch (createError) {
      if (createError.status !== 422) {
        throw createError;
      }
    }
  }
}

const testExcludePathspecs = [
  ':(glob,exclude)**/__tests__/**',
  ':(glob,exclude)**/test/**',
  ':(glob,exclude)**/tests/**',
  ':(glob,exclude)**/*.test.*',
  ':(glob,exclude)**/*.spec.*',
];

function sumNumstat(text) {
  return text
    .split('\n')
    .filter(Boolean)
    .reduce((total, line) => {
      const [insertionsRaw = '0', deletionsRaw = '0'] = line.split('\t');
      const additions = insertionsRaw === '-' ? 0 : Number.parseInt(insertionsRaw, 10) || 0;
      const deletions = deletionsRaw === '-' ? 0 : Number.parseInt(deletionsRaw, 10) || 0;
      return total + additions + deletions;
    }, 0);
}

function resolveSizeLabel(totalChangedLines) {
  if (totalChangedLines < 10) {
    return 'size:XS';
  }
  if (totalChangedLines < 30) {
    return 'size:S';
  }
  if (totalChangedLines < 100) {
    return 'size:M';
  }
  if (totalChangedLines < 500) {
    return 'size:L';
  }
  if (totalChangedLines < 1000) {
    return 'size:XL';
  }
  return 'size:XXL';
}

try {
  execFileSync('git', ['fetch', '--no-tags', 'origin', baseSha], { stdio: 'inherit' });
  const headTrackingRef = `refs/remotes/pr-ci-label/${issueNumber}`;
  execFileSync(
    'git',
    ['fetch', '--no-tags', 'origin', `+refs/pull/${issueNumber}/head:${headTrackingRef}`],
    { stdio: 'inherit' },
  );
  const resolvedHeadSha = execFileSync('git', ['rev-parse', headTrackingRef], {
    encoding: 'utf8',
  }).trim();
  if (resolvedHeadSha !== headSha) {
    core.warning(
      `Fetched head SHA ${resolvedHeadSha} does not match pull_request.head.sha ${headSha}; using fetched ref for sizing.`,
    );
  }

  execFileSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { stdio: 'inherit' });

  const diffArgs = [
    'diff',
    '--numstat',
    '--ignore-all-space',
    '--ignore-blank-lines',
    `${baseSha}...${resolvedHeadSha}`,
  ];

  const totalChangedLines = sumNumstat(execFileSync('git', diffArgs, { encoding: 'utf8' }));
  const nonTestChangedLines = sumNumstat(
    execFileSync('git', [...diffArgs, '--', '.', ...testExcludePathspecs], { encoding: 'utf8' }),
  );
  const testChangedLines = Math.max(0, totalChangedLines - nonTestChangedLines);
  const changedLines = nonTestChangedLines === 0 ? testChangedLines : nonTestChangedLines;
  const nextSizeName = resolveSizeLabel(changedLines);

  const changedFiles = execFileSync(
    'git',
    ['diff', '--name-only', `${baseSha}...${resolvedHeadSha}`],
    { encoding: 'utf8' },
  )
    .split('\n')
    .filter(Boolean);
  const wantDependencies = changedFiles.some(
    f => f === 'package.json' || f === 'package-lock.json',
  );

  const { data: currentLabels } = await github.rest.issues.listLabelsOnIssue({
    owner: context.repo.owner,
    repo: context.repo.repo,
    issue_number: issueNumber,
    per_page: 100,
  });

  const managedNames = new Set(managedDefinitions.map(d => d.name));

  for (const label of currentLabels) {
    if (!managedNames.has(label.name)) {
      continue;
    }
    const isSize = sizeNames.has(label.name);
    const shouldRemove
      = (isSize && label.name !== nextSizeName)
        || (!isSize && label.name === 'dependencies' && !wantDependencies);
    if (!shouldRemove) {
      continue;
    }
    try {
      await github.rest.issues.removeLabel({
        owner: context.repo.owner,
        repo: context.repo.repo,
        issue_number: issueNumber,
        name: label.name,
      });
    }
    catch (removeError) {
      if (removeError.status !== 404) {
        throw removeError;
      }
    }
  }

  const { data: afterRemove } = await github.rest.issues.listLabelsOnIssue({
    owner: context.repo.owner,
    repo: context.repo.repo,
    issue_number: issueNumber,
    per_page: 100,
  });
  const have = new Set(afterRemove.map(l => l.name));
  const toAdd = [];
  if (!have.has(nextSizeName)) {
    toAdd.push(nextSizeName);
  }
  if (wantDependencies && !have.has('dependencies')) {
    toAdd.push('dependencies');
  }
  if (toAdd.length > 0) {
    await github.rest.issues.addLabels({
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: issueNumber,
      labels: toAdd,
    });
  }

  const classification
    = nonTestChangedLines === 0
      ? testChangedLines > 0
        ? 'test-only PR'
        : 'no line changes'
      : testChangedLines > 0
        ? 'test lines excluded'
        : 'all non-test changes';
  core.info(
    `PR #${issueNumber}: ${nonTestChangedLines} non-test lines, ${testChangedLines} test lines, ${changedLines} effective lines -> ${nextSizeName} (${classification}); dependencies=${wantDependencies}`,
  );
}
catch (err) {
  core.warning(`PR label sync skipped or failed: ${err.message}`);
}
};