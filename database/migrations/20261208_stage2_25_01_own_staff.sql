-- Stage 2, phase 25 / 01: dFresh has its own staff records and no longer reads dAdmin (docs/claude-tasks/phase-25-own-staff-no-dadmin.md).
-- dFresh moves to its own server; dAdmin stays on the old one. The three dAdmin tables the code read become dFresh
-- tables with the same column names:
-- a. staff: the people who sign in to the dFresh admin. Only what dFresh uses (no bank, ID, address, salary data).
--    account_pass is a bcrypt hash, never plain text. job_position / emp_department are plain text here (dAdmin kept
--    ids into its own lists). active 0 or deleted_time set = left: no sign-in, as before.
-- b. login_otp: the e-mailed sign-in codes (one row per person, hashed, 10 minutes, 5 tries).
-- c. login_session_revoke: "sign out everywhere" (a new password signs the person out of every open session).
-- No data is copied here: `npm run staff:import -- --from <dadmin database>` copies today's people once (read only on
-- dAdmin); a fresh install with no dAdmin adds its first Admin with `npm run staff:add`.
USE dfresh;

CREATE TABLE IF NOT EXISTS staff (
  emp_id          VARCHAR(20)  NOT NULL,                 -- e.g. 'DZIND148' - VARCHAR, never a number
  emp_first_name  VARCHAR(100) NOT NULL,
  emp_last_name   VARCHAR(100) NOT NULL DEFAULT '',
  emp_mail_id     VARCHAR(150) NOT NULL,                 -- work e-mail: the sign-in name and where codes go
  emp_mobile_no   VARCHAR(15)  NULL,
  emp_profile_img TEXT         NULL,                     -- a photo URL (as dAdmin had it)
  account_pass    VARCHAR(255) NULL,                     -- bcrypt hash; NULL = cannot sign in until a password is set
  job_position    VARCHAR(100) NULL,                     -- job title, text
  emp_department  VARCHAR(100) NULL,                     -- department, text
  active          TINYINT(1)   NOT NULL DEFAULT 1,
  deleted_time    DATETIME     NULL,                     -- UTC; set = left the company
  pass_changed_at DATETIME     NULL,                     -- UTC
  source          VARCHAR(20)  NOT NULL DEFAULT 'dfresh', -- 'dadmin-import' for the one-time copy
  created_by      VARCHAR(20)  NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by      VARCHAR(20)  NULL,
  updated_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (emp_id),
  UNIQUE KEY uq_staff_mail (emp_mail_id),
  UNIQUE KEY uq_staff_mobile (emp_mobile_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS login_otp (
  otp_id       BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT,
  app_key      VARCHAR(40)      NOT NULL,
  emp_id       VARCHAR(20)      NOT NULL,
  email        VARCHAR(255)     NOT NULL,
  otp_hash     VARCHAR(255)     NOT NULL,
  expires_at   DATETIME         NOT NULL,
  attempts     TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_time DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (otp_id),
  UNIQUE KEY uq_login_otp (app_key, emp_id),
  KEY ix_login_otp_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS login_session_revoke (
  app_key    VARCHAR(40) NOT NULL,
  emp_id     VARCHAR(20) NOT NULL,                       -- '*' = everyone
  revoked_at DATETIME(3) NOT NULL,                       -- UTC (dFresh sessions run in UTC)
  revoked_by VARCHAR(20) NULL,
  PRIMARY KEY (app_key, emp_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
