-- 004: Session versioning for access-token revocation.
-- Each user has a session_version counter. Access tokens embed the version at
-- sign time. On logout-all the counter increments, instantly invalidating
-- every previously issued access token without a blacklist.

ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1;
