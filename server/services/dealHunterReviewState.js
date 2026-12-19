/**
 * Whether the machine's judgment moved since the owner reviewed (or pursued) a listing.
 * The storage providers' rule (`changed_since_review`): a recorded conclusion digest decides
 * alone, so a re-score under new rules that concludes the same is not a change. Reviews older
 * than conclusion digests compare the input fingerprint.
 */
export function scoreChangedSinceReview(score) {
  if (!score) return false;
  if (score.changed_since_review || score.changedSinceReview) return true;
  return score.reviewed_semantic_digest
    ? score.reviewed_semantic_digest !== score.semantic_digest
    : Boolean(score.reviewed_fingerprint) && score.reviewed_fingerprint !== score.score_fingerprint;
}
