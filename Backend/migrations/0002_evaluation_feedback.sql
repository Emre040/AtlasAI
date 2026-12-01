-- 0002: the evaluation_feedback table (the optional consent and ratings under an answer).
-- Adds one table and changes nothing else.

SET NAMES utf8mb4;

-- A visitor's optional consent to share one question and AtlasAI's answer with the AtlasAI team
-- for evaluation, and the visitor's own ratings of that answer (Nature Methods revision of
-- NMETH-BC65864A, 30 Nov 2026: a prospective evaluation through the public interface, with an
-- optional prompt to consent and to rate correctness, completeness and usefulness). One row per
-- answer. Nothing is shared unless `consent` is 'shared'; a withdrawal keeps the row as 'withdrawn'
-- with its ratings and comment cleared, so the pair leaves every export. The question and answer
-- themselves stay in `messages`; this row only points at the answer.
CREATE TABLE IF NOT EXISTS `atlasai`.`evaluation_feedback` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `public_id` BINARY(16) NOT NULL COMMENT 'UUIDv7 bytes',
  `visitor_id` BIGINT UNSIGNED NOT NULL,
  `conversation_id` BIGINT UNSIGNED NOT NULL,
  `assistant_message_id` BIGINT UNSIGNED NOT NULL,
  `consent` ENUM('shared','declined','withdrawn') NOT NULL,
  `consent_text_version` VARCHAR(32) NOT NULL COMMENT 'Which wording of the consent the visitor saw',
  `correctness` TINYINT UNSIGNED NULL COMMENT '1 to 5',
  `completeness` TINYINT UNSIGNED NULL COMMENT '1 to 5',
  `usefulness` TINYINT UNSIGNED NULL COMMENT '1 to 5',
  `comment_text` TEXT NULL,
  `created_unix_ms` BIGINT UNSIGNED NOT NULL,
  `updated_unix_ms` BIGINT UNSIGNED NOT NULL,
  `revision` BIGINT UNSIGNED NOT NULL DEFAULT 1,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_evaluation_feedback_public_id` (`public_id`),
  UNIQUE KEY `uq_evaluation_feedback_answer` (`assistant_message_id`),
  KEY `idx_evaluation_feedback_consent_updated` (`consent`, `updated_unix_ms`, `id`),
  KEY `idx_evaluation_feedback_visitor` (`visitor_id`, `updated_unix_ms`),
  CONSTRAINT `fk_evaluation_feedback_visitor`
    FOREIGN KEY (`visitor_id`) REFERENCES `atlasai`.`visitors` (`id`)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT `fk_evaluation_feedback_answer`
    FOREIGN KEY (`assistant_message_id`, `conversation_id`)
    REFERENCES `atlasai`.`messages` (`id`, `conversation_id`)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT `chk_evaluation_feedback_ratings` CHECK (
    (`correctness` IS NULL OR `correctness` BETWEEN 1 AND 5)
    AND (`completeness` IS NULL OR `completeness` BETWEEN 1 AND 5)
    AND (`usefulness` IS NULL OR `usefulness` BETWEEN 1 AND 5)
  ),
  CONSTRAINT `chk_evaluation_feedback_only_shared_rated` CHECK (
    `consent` = 'shared'
    OR (`correctness` IS NULL AND `completeness` IS NULL AND `usefulness` IS NULL AND `comment_text` IS NULL)
  ),
  CONSTRAINT `chk_evaluation_feedback_time_order` CHECK (`updated_unix_ms` >= `created_unix_ms`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci ROW_FORMAT=DYNAMIC;
