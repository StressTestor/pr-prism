export const PRS_QUERY = `
  query($owner: String!, $repo: String!, $states: [PullRequestState!]!, $pageSize: Int = 100, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequests(first: $pageSize, after: $cursor, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          number
          title
          body
          state
          author { login __typename }
          createdAt
          updatedAt
          closedAt
          additions
          deletions
          changedFiles
          headRefOid
          labels(first: 20) { nodes { name } }
          closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } }
          reviews { totalCount }
          files(first: 100) { totalCount nodes { path } }
          commits(last: 1) {
            nodes {
              commit {
                statusCheckRollup { state }
              }
            }
          }
        }
      }
    }
  }
`;

export const ISSUES_QUERY = `
  query($owner: String!, $repo: String!, $states: [IssueState!]!, $pageSize: Int = 100, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      issues(first: $pageSize, after: $cursor, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          number
          title
          body
          state
          author { login __typename }
          createdAt
          updatedAt
          closedAt
          labels(first: 20) { nodes { name } }
        }
      }
    }
  }
`;

export const AUTHOR_MERGE_COUNT_QUERY = `
  query($q: String!) {
    search(query: $q, type: ISSUE, first: 0) { issueCount }
  }
`;

/** Response field of the i-th search in a merge counts request. GitHub uses it in an error path too. */
export const searchAlias = (i: number): string => `a${i}`;

/** Query and variables that ask for the hit counts of several searches in one request. */
export function mergeCountsRequest(searches: string[]): [query: string, variables: Record<string, string>] {
  const fields = searches.map(
    (_, i) => `${searchAlias(i)}: search(query: $q${i}, type: ISSUE, first: 0) { issueCount }`,
  );
  return [
    `
  query(${searches.map((_, i) => `$q${i}: String!`).join(", ")}) {
    ${fields.join("\n    ")}
  }
`,
    Object.fromEntries(searches.map((search, i) => [`q${i}`, search])),
  ];
}
