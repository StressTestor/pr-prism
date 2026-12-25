/**
 * PR fields that can change while updatedAt stands still, plus what tells whether the PR moved. The CI state is read on
 * the PR itself: reaching it through commits(last: 1) makes GitHub load the commit list for the same answer.
 */
const PR_DRIFTING_FIELDS = `
          id
          number
          state
          updatedAt
          headRefOid
          author { login __typename }
          labels(first: 20) { nodes { name } }
          closingIssuesReferences(first: 100) { totalCount nodes { number repository { nameWithOwner } } }
          reviews { totalCount }
          statusCheckRollup { state }`;

const PR_FIELDS = `${PR_DRIFTING_FIELDS}
          title
          body
          createdAt
          closedAt
          additions
          deletions
          changedFiles
          files(first: 100) { totalCount nodes { path } }`;

const ISSUE_FIELDS = `
          id
          number
          title
          body
          state
          author { login __typename }
          createdAt
          updatedAt
          closedAt
          labels(first: 20) { nodes { name } }`;

export const PRS_QUERY = `
  query($owner: String!, $repo: String!, $states: [PullRequestState!]!, $pageSize: Int = 100, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequests(first: $pageSize, after: $cursor, states: $states, orderBy: {field: UPDATED_AT, direction: DESC}) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {${PR_FIELDS}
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
        nodes {${ISSUE_FIELDS}
        }
      }
    }
  }
`;

const nodesQuery = (type: "PullRequest" | "Issue", fields: string) => `
  query($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on ${type} {${fields}
      }
    }
  }
`;

export const PRS_REFRESH_QUERY = nodesQuery("PullRequest", PR_DRIFTING_FIELDS);
export const PRS_BY_ID_QUERY = nodesQuery("PullRequest", PR_FIELDS);
export const ISSUES_BY_ID_QUERY = nodesQuery("Issue", ISSUE_FIELDS);

export const AUTHOR_MERGE_COUNT_QUERY = `
  query($q: String!) {
    search(query: $q, type: ISSUE, first: 0) { issueCount }
  }
`;
