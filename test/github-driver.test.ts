import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyCache } from '../src/cache.js';
import { applyClosingReferences, applyEvent, entriesFromCache, excludedShas, fetchDefaultBranch, fetchPullRequestBaseRef, findSquashMergePr, GithubRateLimitError, walkNewEvents } from '../src/drivers/github.js';
import type { DriverOptions } from '../src/types.js';

const OPTIONS: DriverOptions = {
  owner: 'acme',
  repo: 'widget',
  token: 'token',
  enhancementLabels: ['enhancement'],
  bugLabels: ['bug'],
  excludeLabels: ['wontfix'],
};

function issueUser(login: string, botLogin = false) {
  return { login, type: botLogin ? 'Bot' : 'User' };
}

describe('applyEvent + entriesFromCache', () => {
  it('records an issue close as a shipped entry', () => {
    const cache = emptyCache();
    applyEvent(cache, {
      id: 1,
      event: 'closed',
      commit_id: 'abc123',
      issue: { number: 100, title: 'Fix the thing', user: issueUser('octocat'), labels: [{ name: 'bug' }] },
    });

    const entries = entriesFromCache(cache, OPTIONS);
    expect(entries).toEqual([
      { number: 100, kind: 'issue', category: 'bug', title: 'Fix the thing', login: 'octocat', bot: false, sha: 'abc123' },
    ]);
  });

  it('does not ship a PR that was closed without merging', () => {
    const cache = emptyCache();
    applyEvent(cache, {
      id: 1,
      event: 'closed',
      commit_id: null,
      issue: {
        number: 200,
        title: 'Abandoned PR',
        user: issueUser('octocat'),
        labels: [],
        pull_request: { merged_at: null },
      },
    });

    expect(entriesFromCache(cache, OPTIONS)).toEqual([]);
  });

  it('ships a merged PR', () => {
    const cache = emptyCache();
    applyEvent(cache, {
      id: 1,
      event: 'merged',
      commit_id: 'def456',
      issue: {
        number: 300,
        title: 'Add feature',
        user: issueUser('octocat'),
        labels: [{ name: 'enhancement' }],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
      },
    });

    expect(entriesFromCache(cache, OPTIONS)).toEqual([
      { number: 300, kind: 'pr', category: 'enhancement', title: 'Add feature', login: 'octocat', bot: false, sha: 'def456' },
    ]);
  });

  it('invalidates the shipped sha on reopen', () => {
    const cache = emptyCache();
    const issue = { number: 100, title: 'Flaky', user: issueUser('octocat'), labels: [] };
    applyEvent(cache, { id: 1, event: 'closed', commit_id: 'abc123', issue });
    applyEvent(cache, { id: 2, event: 'reopened', commit_id: null, issue });

    expect(entriesFromCache(cache, OPTIONS)).toEqual([]);
    expect(cache.entries['100'].sha).toBeUndefined();
  });

  it('updates labels from labeled/unlabeled and excludes on exclude-labels', () => {
    const cache = emptyCache();
    const issue = { number: 100, title: 'Something', user: issueUser('octocat'), labels: [{ name: 'bug' }] };
    applyEvent(cache, { id: 1, event: 'closed', commit_id: 'abc123', issue });
    applyEvent(cache, {
      id: 2,
      event: 'labeled',
      commit_id: null,
      issue: { ...issue, labels: [{ name: 'bug' }, { name: 'wontfix' }] },
      label: { name: 'wontfix' },
    });

    expect(entriesFromCache(cache, OPTIONS)).toEqual([]);
  });

  it('updates the cached title on rename', () => {
    const cache = emptyCache();
    const issue = { number: 100, title: 'Old title', user: issueUser('octocat'), labels: [] };
    applyEvent(cache, { id: 1, event: 'closed', commit_id: 'abc123', issue });
    applyEvent(cache, {
      id: 2,
      event: 'renamed',
      commit_id: null,
      issue,
      rename: { from: 'Old title', to: 'New title' },
    });

    expect(entriesFromCache(cache, OPTIONS)[0].title).toBe('New title');
  });

  it('tracks the highest event id as the watermark', () => {
    const cache = emptyCache();
    const issue = { number: 100, title: 'x', user: issueUser('octocat'), labels: [] };
    applyEvent(cache, { id: 5, event: 'closed', commit_id: 'abc123', issue });
    applyEvent(cache, { id: 3, event: 'labeled', commit_id: null, issue, label: { name: 'bug' } });

    expect(cache.lastEventId).toBe(5);
  });

  it('renders bot author logins with the [bot] suffix stripped from the app URL', () => {
    const cache = emptyCache();
    applyEvent(cache, {
      id: 1,
      event: 'merged',
      commit_id: 'abc123',
      issue: {
        number: 400,
        title: 'Bump dependency',
        user: issueUser('dependabot[bot]', true),
        labels: [],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
      },
    });

    const [entry] = entriesFromCache(cache, OPTIONS);
    expect(entry.bot).toBe(true);
    expect(entry.login).toBe('dependabot[bot]');
  });
});

describe('excludedShas', () => {
  it('collects the sha of any entry whose labels intersect excludeLabels', () => {
    const cache = emptyCache();
    applyEvent(cache, {
      id: 1,
      event: 'merged',
      commit_id: 'dep-sha',
      issue: {
        number: 900,
        title: 'Bump some-lib',
        user: issueUser('dependabot[bot]', true),
        labels: [{ name: 'dependencies' }],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
      },
    });
    applyEvent(cache, {
      id: 2,
      event: 'merged',
      commit_id: 'real-fix-sha',
      issue: {
        number: 901,
        title: 'fix crash',
        user: issueUser('octocat'),
        labels: [{ name: 'bug' }],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
      },
    });

    expect(excludedShas(cache, ['dependencies'])).toEqual(new Set(['dep-sha']));
  });

  it('ignores an entry with no recorded sha', () => {
    const cache = emptyCache();
    applyEvent(cache, {
      id: 1,
      event: 'labeled',
      commit_id: null,
      issue: { number: 900, title: 'still open', user: issueUser('octocat'), labels: [{ name: 'dependencies' }] },
      label: { name: 'dependencies' },
    });

    expect(excludedShas(cache, ['dependencies'])).toEqual(new Set());
  });
});

describe('applyClosingReferences', () => {
  it('backfills an issue closed by a merged PR\'s closing keyword, whose own closed event has no commit_id', () => {
    const cache = emptyCache();
    const closedEvent = {
      id: 1,
      event: 'closed' as const,
      commit_id: null,
      issue: { number: 924, title: 'Put /opt on PATH', user: issueUser('octocat'), labels: [] },
    };
    const mergedEvent = {
      id: 2,
      event: 'merged' as const,
      commit_id: 'merge-sha',
      issue: {
        number: 927,
        title: 'feat: put /opt on PATH',
        user: issueUser('octocat'),
        labels: [],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
        body: 'Fixes #924',
      },
    };
    applyEvent(cache, closedEvent);
    applyEvent(cache, mergedEvent);
    applyClosingReferences(cache, [closedEvent, mergedEvent]);

    expect(entriesFromCache(cache, OPTIONS)).toContainEqual(
      { number: 924, kind: 'issue', category: 'issue', title: 'Put /opt on PATH', login: 'octocat', bot: false, sha: 'merge-sha' },
    );
  });

  it('recognizes closes/fixes/resolves, case-insensitively, with or without a colon', () => {
    for (const keyword of ['Closes', 'CLOSED', 'fix', 'Fixed', 'resolve', 'Resolves:'])
    {
      const cache = emptyCache();
      applyEvent(cache, { id: 1, event: 'closed', commit_id: null, issue: { number: 10, title: 'x', user: issueUser('a'), labels: [] } });
      const mergedEvent = {
        id: 2,
        event: 'merged' as const,
        commit_id: 'sha',
        issue: {
          number: 20,
          title: 'y',
          user: issueUser('a'),
          labels: [],
          pull_request: { merged_at: '2024-01-01T00:00:00Z' },
          body: `${keyword} #10`,
        },
      };
      applyEvent(cache, mergedEvent);
      applyClosingReferences(cache, [mergedEvent]);

      expect(cache.entries['10'].sha).toBe('sha');
    }
  });

  it('does not backfill from a non-closing mention like "See #924"', () => {
    const cache = emptyCache();
    applyEvent(cache, { id: 1, event: 'closed', commit_id: null, issue: { number: 924, title: 'x', user: issueUser('a'), labels: [] } });
    const mergedEvent = {
      id: 2,
      event: 'merged' as const,
      commit_id: 'sha',
      issue: {
        number: 927,
        title: 'y',
        user: issueUser('a'),
        labels: [],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
        body: 'See #924 for context',
      },
    };
    applyEvent(cache, mergedEvent);
    applyClosingReferences(cache, [mergedEvent]);

    expect(cache.entries['924'].sha).toBeUndefined();
  });

  it('does not overwrite a sha already set from the issue\'s own closed event', () => {
    const cache = emptyCache();
    applyEvent(cache, { id: 1, event: 'closed', commit_id: 'direct-sha', issue: { number: 924, title: 'x', user: issueUser('a'), labels: [] } });
    const mergedEvent = {
      id: 2,
      event: 'merged' as const,
      commit_id: 'merge-sha',
      issue: {
        number: 927,
        title: 'y',
        user: issueUser('a'),
        labels: [],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
        body: 'Fixes #924',
      },
    };
    applyEvent(cache, mergedEvent);
    applyClosingReferences(cache, [mergedEvent]);

    expect(cache.entries['924'].sha).toBe('direct-sha');
  });

  it('is a no-op when the referenced issue was never independently observed', () => {
    const cache = emptyCache();
    const mergedEvent = {
      id: 1,
      event: 'merged' as const,
      commit_id: 'sha',
      issue: {
        number: 927,
        title: 'y',
        user: issueUser('a'),
        labels: [],
        pull_request: { merged_at: '2024-01-01T00:00:00Z' },
        body: 'Fixes #924',
      },
    };
    applyEvent(cache, mergedEvent);

    expect(() => applyClosingReferences(cache, [mergedEvent])).not.toThrow();
    expect(cache.entries['924']).toBeUndefined();
  });
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return { ok: status >= 200 && status < 300, status, headers: new Headers(headers), json: async () => body } as Response;
}

function primaryRateLimitResponse(): Response {
  return jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
}

function secondaryRateLimitResponse(): Response {
  return jsonResponse(403, { message: 'You have exceeded a secondary rate limit' }, { 'retry-after': '60' });
}

function issueEvent(id: number) {
  return {
    id,
    event: 'labeled',
    commit_id: null,
    issue: { number: id, title: `event ${id}`, user: issueUser('octocat'), labels: [] },
  };
}

function pageResponse(events: ReturnType<typeof issueEvent>[], lastPage: number | undefined): Response {
  const headers: Record<string, string> = lastPage === undefined
    ? {}
    : { link: `<https://api.github.com/repos/acme/widget/issues/events?page=${lastPage}>; rel="last"` };
  return jsonResponse(200, events, headers);
}

function pageOf(url: string): number {
  return Number(new URL(url).searchParams.get('page'));
}

describe('walkNewEvents', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // GitHub serves /issues/events NEWEST-FIRST: page 1 holds the highest ids
  // and the last page is the oldest history. Model that faithfully.
  function stubFeed(ids: number[], perPage = 100, drift?: (requestNumber: number) => void) {
    let requests = 0;
    const fetchMock = vi.fn(async (url: string) => {
      drift?.(requests);
      requests += 1;
      const page = pageOf(url);
      const sorted = [...ids].sort((a, b) => b - a);
      const slice = sorted.slice((page - 1) * perPage, page * perPage);
      return pageResponse(slice.map(issueEvent), Math.max(1, Math.ceil(sorted.length / perPage)));
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

  it('returns every event when everything fits on a single page', async () => {
    stubFeed([1, 2]);

    const events = await walkNewEvents('acme', 'widget', 'token', 0);

    expect(events.map((event) => event.id)).toEqual([1, 2]);
  });

  // The aklivity/zilla 2.9.0-rc8 regression. With a warm cache, everything
  // newer than the watermark can span several pages (here 250 new events =
  // pages 1-3). The old walk read page 1 and then jumped to the OLDEST page,
  // saw nothing new, and stopped — losing pages 2 and 3 with no error.
  it('reads every page newer than the watermark, not just page 1', async () => {
    const fetchMock = stubFeed(range(1, 1000));

    const events = await walkNewEvents('acme', 'widget', 'token', 750);

    expect(events.map((event) => event.id)).toEqual(range(751, 1000));
    // Pages 1-3 hold new events; page 4 is the first fully-old page, plus
    // one grace page (5). Nothing near the oldest page may be requested.
    expect(fetchMock.mock.calls.map(([url]) => pageOf(url as string))).toEqual([1, 2, 3, 4, 5]);
  });

  it('does a full walk when there is no watermark yet', async () => {
    stubFeed(range(1, 250));

    const events = await walkNewEvents('acme', 'widget', 'token', 0);

    expect(events.map((event) => event.id)).toEqual(range(1, 250));
  });

  it('stops after the grace page once the watermark is passed', async () => {
    const fetchMock = stubFeed(range(1, 1000));

    const events = await walkNewEvents('acme', 'widget', 'token', 990);

    expect(events.map((event) => event.id)).toEqual(range(991, 1000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns nothing when no event is newer than the watermark', async () => {
    stubFeed(range(1, 300));

    const events = await walkNewEvents('acme', 'widget', 'token', 300);

    expect(events).toEqual([]);
  });

  it('keeps going past a straggler whose id is lower than its feed neighbours', async () => {
    // Same-second events are not strictly id-ordered in the feed, so a page
    // can mix ids either side of the watermark; the walk must not stop early.
    const fetchMock = vi.fn(async (url: string) => {
      const page = pageOf(url);
      const byPage: Record<number, number[]> = {
        1: range(5001, 5100).reverse(),
        2: [5000, ...range(4901, 4999).reverse()],
        3: range(1, 100).reverse(),
        4: range(1, 50).reverse(),
      };
      return pageResponse((byPage[page] ?? []).map(issueEvent), 4);
    });
    vi.stubGlobal('fetch', fetchMock);

    const events = await walkNewEvents('acme', 'widget', 'token', 4990);

    expect(events.map((event) => event.id).slice(0, 2)).toEqual([4991, 4992]);
    expect(events).toHaveLength(110);
  });

  // New events land at the FRONT of the feed, pushing already-listed events
  // to a higher page number — i.e. ahead of the walk, never behind it. So
  // drift costs a duplicate (deduplicated), never a missed event.
  it('survives events arriving mid-walk (pagination drift) without loss or duplicates', async () => {
    const ids = range(1, 300);
    let nextId = 301;
    const fetchMock = stubFeed(ids, 100, () => {
      // Every request, 15 new events land at the front of the feed.
      for (let n = 0; n < 15; n += 1)
      {
        ids.push(nextId);
        nextId += 1;
      }
    });

    const events = await walkNewEvents('acme', 'widget', 'token', 100);

    const got = events.map((event) => event.id);
    expect(new Set(got).size).toBe(got.length);
    // Everything that existed when the walk began (101..300) must be present.
    for (const id of range(101, 300))
    {
      expect(got).toContain(id);
    }
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe('fetchPullRequestBaseRef', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the base ref on a 2xx response', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { base: { ref: 'feature/grpc-kafka' } }));
    vi.stubGlobal('fetch', fetchMock);

    const baseRef = await fetchPullRequestBaseRef('aklivity', 'zilla', 174, 'token');

    expect(baseRef).toBe('feature/grpc-kafka');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/aklivity/zilla/pulls/174',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token' }) }),
    );
  });

  it('returns undefined on a non-2xx response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(404, {})));
    expect(await fetchPullRequestBaseRef('aklivity', 'zilla', 999999, 'token')).toBeUndefined();
  });

  it('throws GithubRateLimitError on a primary rate-limit response, not undefined', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => primaryRateLimitResponse()));
    await expect(fetchPullRequestBaseRef('aklivity', 'zilla', 174, 'token')).rejects.toThrow(GithubRateLimitError);
  });

  it('throws GithubRateLimitError on a secondary (abuse-detection) rate-limit response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => secondaryRateLimitResponse()));
    await expect(fetchPullRequestBaseRef('aklivity', 'zilla', 174, 'token')).rejects.toThrow(GithubRateLimitError);
  });

  it('throws GithubRateLimitError on a 429', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(429, {})));
    await expect(fetchPullRequestBaseRef('aklivity', 'zilla', 174, 'token')).rejects.toThrow(GithubRateLimitError);
  });
});

describe('findSquashMergePr', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the number of the first matching merged PR, filtering by both head and base', async () => {
    const fetchMock = vi.fn(async (_url: string) => jsonResponse(200, { items: [{ number: 225 }] }));
    vi.stubGlobal('fetch', fetchMock);

    const prNumber = await findSquashMergePr('aklivity', 'zilla', 'feature/grpc-kafka', 'develop', 'token');

    expect(prNumber).toBe(225);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toContain('search/issues?q=');
    expect(decodeURIComponent(url)).toContain('repo:aklivity/zilla type:pr is:merged head:feature/grpc-kafka base:develop');
  });

  it('returns undefined when no PR matches', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(200, { items: [] })));
    expect(await findSquashMergePr('aklivity', 'zilla', 'feature/never-merged', 'develop', 'token')).toBeUndefined();
  });

  it('returns undefined on an ordinary 403 (e.g. token lacks scope), not a rate-limit shape', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(403, { message: 'Resource not accessible by integration' })));
    expect(await findSquashMergePr('aklivity', 'zilla', 'feature/grpc-kafka', 'develop', 'token')).toBeUndefined();
  });

  it('throws GithubRateLimitError on a rate-limit response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => primaryRateLimitResponse()));
    await expect(findSquashMergePr('aklivity', 'zilla', 'feature/grpc-kafka', 'develop', 'token')).rejects.toThrow(GithubRateLimitError);
  });
});

describe('fetchDefaultBranch', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the default branch on a 2xx response', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, { default_branch: 'develop' }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await fetchDefaultBranch('aklivity', 'zilla', 'token')).toBe('develop');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.github.com/repos/aklivity/zilla',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token' }) }),
    );
  });

  it('returns undefined on a non-2xx response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(404, {})));
    expect(await fetchDefaultBranch('aklivity', 'nonexistent', 'token')).toBeUndefined();
  });

  it('throws GithubRateLimitError on a rate-limit response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => primaryRateLimitResponse()));
    await expect(fetchDefaultBranch('aklivity', 'zilla', 'token')).rejects.toThrow(GithubRateLimitError);
  });
});
