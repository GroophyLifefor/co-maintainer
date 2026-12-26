/** Whose comments review rules are learned from. A rule enters the guide that
 * becomes part of every later review's system prompt, and on a public
 * repository anyone can comment. */
import type { Json } from "../types.ts";
import type { CommentAuthor, PullRequest } from "../knowledge/types.ts";

const LEARNED_FROM = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function authorOf(item: Json): CommentAuthor {
  const user = (item.user ?? {}) as Json;
  return {
    login: String(user.login ?? ""),
    association: String(item.author_association ?? ""),
  };
}

/** The pull request as extraction may see it: the entries written by an owner,
 * member or collaborator other than the App's bot, `max` comments of each kind
 * at most. An entry with no known author is left out. `leftOut` counts the
 * entries dropped for their author, not the ones over `max`. */
export function learnablePullRequest(
  pr: PullRequest,
  botLogin: string | undefined,
  max = Infinity,
): { pr: PullRequest; leftOut: number } {
  let leftOut = 0;
  const select = (
    texts: string[],
    urls: string[] | undefined,
    authors: CommentAuthor[] | undefined,
    limit: number,
  ) => {
    const allowed: number[] = [];
    texts.forEach((_, index) => {
      const author = authors?.[index];
      if (
        author &&
        LEARNED_FROM.has(author.association) &&
        author.login !== botLogin
      ) {
        allowed.push(index);
      } else leftOut++;
    });
    const kept = allowed.slice(0, limit);
    return {
      texts: kept.map((index) => texts[index]!),
      urls: urls && kept.map((index) => urls[index] ?? ""),
      authors: authors && kept.map((index) => authors[index]!),
    };
  };
  const comments = select(pr.comments, pr.commentUrls, pr.commentAuthors, max);
  const inline = select(
    pr.reviewComments,
    pr.reviewCommentUrls,
    pr.reviewCommentAuthors,
    max,
  );
  const reviews = select(pr.reviews, pr.reviewUrls, pr.reviewAuthors, Infinity);
  return {
    pr: {
      ...pr,
      comments: comments.texts,
      reviewComments: inline.texts,
      reviews: reviews.texts,
      ...(comments.urls ? { commentUrls: comments.urls } : {}),
      ...(inline.urls ? { reviewCommentUrls: inline.urls } : {}),
      ...(reviews.urls ? { reviewUrls: reviews.urls } : {}),
      ...(comments.authors ? { commentAuthors: comments.authors } : {}),
      ...(inline.authors ? { reviewCommentAuthors: inline.authors } : {}),
      ...(reviews.authors ? { reviewAuthors: reviews.authors } : {}),
    },
    leftOut,
  };
}
