CREATE TABLE IF NOT EXISTS app_config (
    config_key VARCHAR(64) NOT NULL PRIMARY KEY,
    config_value TEXT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS email_notification_outbox (
    event_id CHAR(64) NOT NULL PRIMARY KEY,
    event_type VARCHAR(32) NOT NULL,
    target_email VARCHAR(254) NOT NULL,
    target_hash CHAR(64) NOT NULL,
    subject VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    attempts INT UNSIGNED NOT NULL DEFAULT 0,
    next_attempt_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
    lease_token CHAR(36) NULL,
    lease_until BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_error VARCHAR(32) NULL,
    delivered_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_email_delivery (target_hash,delivered_at,next_attempt_at,lease_until)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS email_notification_observations (
    source_type VARCHAR(16) NOT NULL,
    record_key VARCHAR(128) NOT NULL,
    target_hash CHAR(64) NOT NULL,
    version_key CHAR(64) NOT NULL,
    enabled_since BIGINT UNSIGNED NOT NULL,
    PRIMARY KEY (source_type,record_key,target_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS email_balance_alerts (
    alert_key CHAR(64) NOT NULL PRIMARY KEY,
    account_key CHAR(64) NOT NULL,
    target_hash CHAR(64) NOT NULL,
    is_low TINYINT(1) NOT NULL DEFAULT 0,
    alert_sequence BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_queued_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_checked_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
    next_check_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
    check_token CHAR(36) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cdk_codes (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    cdk_code VARCHAR(32) NOT NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    shipped_at TIMESTAMP NULL DEFAULT NULL,
    used_at TIMESTAMP NULL DEFAULT NULL,
    manual_redeemed_at TIMESTAMP NULL DEFAULT NULL,
    manual_redeemed_by VARCHAR(255) NULL,
    manual_redemption_reason VARCHAR(255) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    type VARCHAR(16) NOT NULL DEFAULT '自助',
    plan_type VARCHAR(64) NOT NULL DEFAULT 'plus' COMMENT 'Self-service canonical type or manual Orbitcard plan ID',
    UNIQUE KEY uniq_cdk_codes_code (cdk_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cdk_redemption_outbox (
    event_id CHAR(64) NOT NULL PRIMARY KEY,
    source VARCHAR(64) NOT NULL,
    target_url VARCHAR(512) NOT NULL,
    payload TEXT NOT NULL,
    attempts INT UNSIGNED NOT NULL DEFAULT 0,
    next_attempt_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
    lease_token CHAR(36) NULL,
    lease_until BIGINT UNSIGNED NOT NULL DEFAULT 0,
    last_error VARCHAR(64) NULL,
    delivered_at TIMESTAMP NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_redemption_delivery (delivered_at, next_attempt_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    job_key VARCHAR(64) NOT NULL,
    token_preview VARCHAR(64) NOT NULL,
    session_payload MEDIUMTEXT NULL,
    manual_result VARCHAR(16) NULL,
    manual_result_reason VARCHAR(255) NULL,
    manual_result_by VARCHAR(128) NULL,
    manual_result_at DATETIME(3) NULL,
    manual_local_released_at DATETIME(3) NULL,
    manual_local_released_by VARCHAR(128) NULL,
    manual_local_release_reason VARCHAR(255) NULL,
    orbitcard_client_order_no VARCHAR(128) NULL,
    orbitcard_state VARCHAR(32) NULL,
    orbitcard_retry_root_job_key VARCHAR(64) NULL,
    orbitcard_retry_attempt_no TINYINT UNSIGNED NOT NULL DEFAULT 1,
    orbitcard_retry_first_card_id BIGINT UNSIGNED NULL,
    orbitcard_retry_second_card_id BIGINT UNSIGNED NULL,
    orbitcard_api_key_hash CHAR(64) NULL,
    orbitcard_plan_type VARCHAR(64) NULL,
    orbitcard_email VARCHAR(255) NULL,
    orbitcard_base_url VARCHAR(255) NULL,
    orbitcard_card_id BIGINT UNSIGNED NULL,
    orbitcard_issue_key VARCHAR(80) NULL,
    orbitcard_required_balance DECIMAL(22,8) NULL,
    cdk_code VARCHAR(32) NULL,
    status VARCHAR(32) NOT NULL,
    message VARCHAR(255) NULL,
    progress INT NOT NULL DEFAULT 0,
    display_time VARCHAR(64) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_task_logs_job_key (job_key),
    KEY idx_task_logs_created (created_at),
    KEY idx_task_logs_status_created (status, created_at),
    KEY idx_task_cdk_id (cdk_code, id),
    KEY idx_task_orbit_recovery (orbitcard_state, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orbitcard_card_fundings (
    funding_key VARCHAR(80) NOT NULL PRIMARY KEY,
    local_released_at DATETIME(3) NULL,
    local_released_by VARCHAR(128) NULL,
    local_release_reason VARCHAR(255) NULL,
    scope CHAR(64) NOT NULL,
    job_key VARCHAR(64) NOT NULL,
    plan_type VARCHAR(64) NOT NULL,
    card_id BIGINT UNSIGNED NOT NULL,
    credential_hash CHAR(64) NOT NULL,
    request_body TEXT NOT NULL,
    amount DECIMAL(14,2) NOT NULL,
    target_balance DECIMAL(22,8) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'prepared',
    order_no VARCHAR(128) NULL,
    provider_status VARCHAR(32) NULL,
    fee_snapshot TEXT NULL,
    retry_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
    message VARCHAR(255) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_oc_funding_job (job_key),
    KEY idx_oc_funding_card (scope,card_id,state),
    KEY idx_oc_funding_recovery (scope,state,updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS admin_login_logs (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    event VARCHAR(32) NOT NULL COMMENT 'login_success/login_failed/2fa_failed/secondary_failed/secondary_success/password_changed/logout',
    admin_email VARCHAR(128) NULL DEFAULT NULL,
    ip VARCHAR(45) NULL DEFAULT NULL,
    user_agent VARCHAR(512) NULL DEFAULT NULL,
    fingerprint VARCHAR(128) NULL DEFAULT NULL,
    detail VARCHAR(512) NULL DEFAULT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_admin_login_created (created_at),
    KEY idx_admin_login_event (event)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orbitcard_managed_cards (
    scope CHAR(64) NOT NULL,
    card_id BIGINT UNSIGNED NOT NULL,
    successful_order_count INT UNSIGNED NOT NULL DEFAULT 0,
    authorization_count INT UNSIGNED NULL,
    authorizations_checked_at DATETIME(3) NULL,
    retirement_key VARCHAR(80) NULL,
    retirement_state VARCHAR(16) NULL,
    disabled_at DATETIME(3) NULL,
    disabled_code VARCHAR(128) NULL,
    disabled_reason VARCHAR(255) NULL,
    disabled_job_key VARCHAR(128) NULL,
    active_job VARCHAR(64) NULL,
    provider_status VARCHAR(32) NOT NULL DEFAULT '',
    product_code VARCHAR(128) NOT NULL DEFAULT '',
    card_bin VARCHAR(8) NOT NULL DEFAULT '',
    last4 VARCHAR(4) NOT NULL DEFAULT '',
    balance DECIMAL(14,2) NULL,
    currency VARCHAR(8) NOT NULL DEFAULT '',
    source VARCHAR(16) NOT NULL DEFAULT 'imported',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (scope, card_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orbitcard_successful_orders (
    scope CHAR(64) NOT NULL,
    client_order_no VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    order_no VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
    card_id BIGINT UNSIGNED NOT NULL,
    result_snapshot TEXT NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (scope, client_order_no),
    UNIQUE KEY uq_oc_successful_order (scope, order_no),
    KEY idx_oc_successful_card (scope, card_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orbitcard_card_authorizations (
    scope CHAR(64) NOT NULL,
    card_id BIGINT UNSIGNED NOT NULL,
    transaction_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (scope, card_id, transaction_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orbitcard_card_uses (
    job_key VARCHAR(64) NOT NULL PRIMARY KEY,
    scope CHAR(64) NOT NULL,
    card_id BIGINT UNSIGNED NOT NULL,
    plan_type VARCHAR(64) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'reserved',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_oc_card_uses (scope, card_id, state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orbitcard_admin_orders (
    request_id CHAR(36) NOT NULL PRIMARY KEY,
    manual_result VARCHAR(16) NULL,
    manual_result_reason VARCHAR(255) NULL,
    manual_result_by VARCHAR(128) NULL,
    manual_result_at DATETIME(3) NULL,
    manual_local_released_at DATETIME(3) NULL,
    manual_local_released_by VARCHAR(128) NULL,
    manual_local_release_reason VARCHAR(255) NULL,
    client_order_no VARCHAR(128) NOT NULL,
    scope CHAR(64) NOT NULL,
    api_key_hash CHAR(64) NOT NULL,
    mode VARCHAR(16) NOT NULL DEFAULT 'test',
    cdk_code VARCHAR(32) NULL,
    plan_type VARCHAR(64) NOT NULL,
    plan_name VARCHAR(128) NOT NULL,
    target_email VARCHAR(255) NOT NULL,
    card_id BIGINT UNSIGNED NOT NULL,
    issue_key VARCHAR(80) NULL,
    admin_email VARCHAR(128) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'prepared',
    task_no VARCHAR(128) NULL,
    snapshot TEXT NULL,
    retry_history MEDIUMTEXT NULL,
    message VARCHAR(255) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_orbitcard_admin_client_order (client_order_no),
    KEY idx_orbitcard_admin_recovery (state, updated_at),
    KEY idx_orbitcard_admin_cdk (cdk_code, created_at),
    KEY idx_orbitcard_admin_target (scope, target_email, plan_type, state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orbitcard_card_issues (
    issue_key VARCHAR(80) NOT NULL PRIMARY KEY,
    local_released_at DATETIME(3) NULL,
    local_released_by VARCHAR(128) NULL,
    local_release_reason VARCHAR(255) NULL,
    scope CHAR(64) NOT NULL,
    job_key VARCHAR(64) NULL,
    replacement_for_card_id BIGINT UNSIGNED NULL,
    replacement_for_job_key VARCHAR(128) NOT NULL DEFAULT '',
    plan_type VARCHAR(64) NOT NULL,
    credential_hash CHAR(64) NOT NULL,
    request_body TEXT NOT NULL,
    product_code VARCHAR(128) NOT NULL,
    amount DECIMAL(14,2) NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'prepared',
    order_no VARCHAR(128) NULL,
    card_id BIGINT UNSIGNED NULL,
    message VARCHAR(255) NULL,
    provider_status VARCHAR(32) NULL,
    completed TINYINT(1) NULL,
    fee_snapshot TEXT NULL,
    retry_at BIGINT UNSIGNED NOT NULL DEFAULT 0,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_oc_issue_recovery (scope, state, updated_at),
    UNIQUE KEY idx_oc_issue_replacement (scope, replacement_for_card_id, replacement_for_job_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Application writes are append-only; all order kinds retain a permanent manual audit.
CREATE TABLE IF NOT EXISTS order_manual_actions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_kind VARCHAR(16) NOT NULL,
    order_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    action VARCHAR(16) NOT NULL,
    release_local_hold TINYINT(1) NOT NULL DEFAULT 0,
    reason VARCHAR(255) NOT NULL,
    admin_email VARCHAR(128) NOT NULL,
    previous_status VARCHAR(32) NOT NULL,
    next_status VARCHAR(32) NOT NULL,
    previous_state VARCHAR(32) NOT NULL,
    next_state VARCHAR(32) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    KEY idx_order_manual_history (order_kind, order_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS gemini_orders (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    order_no VARCHAR(32) NOT NULL,
    cdk_code VARCHAR(32) NOT NULL,
    plan_type VARCHAR(64) NOT NULL,
    upstream_plan_id VARCHAR(64) NOT NULL,
    order_mode VARCHAR(24) NOT NULL DEFAULT 'new',
    use_existing_card TINYINT(1) NOT NULL DEFAULT 0,
    country_code VARCHAR(8) NOT NULL,
    email VARCHAR(255) NOT NULL DEFAULT '',
    auth_mode VARCHAR(16) NOT NULL DEFAULT 'extension',
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    stage VARCHAR(48) NOT NULL DEFAULT 'PENDING',
    stage_label VARCHAR(255) NOT NULL DEFAULT '',
    upstream_order_id VARCHAR(128) NULL,
    upstream_status VARCHAR(64) NULL,
    orbitcard_scope CHAR(64) NULL,
    orbitcard_card_id BIGINT UNSIGNED NULL,
    card_job_key VARCHAR(64) NULL,
    card_last4 VARCHAR(8) NOT NULL DEFAULT '',
    funding_mode VARCHAR(16) NOT NULL DEFAULT 'diff',
    funding_key VARCHAR(80) NULL,
    funding_amount DECIMAL(14,2) NULL,
    retry_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
    retry_max TINYINT UNSIGNED NOT NULL DEFAULT 1,
    tried_card_ids TEXT NULL,
    retry_waiting TINYINT(1) NOT NULL DEFAULT 0,
    retry_slot_id VARCHAR(128) NULL,
    retry_slot_token VARCHAR(255) NULL,
    retry_push_url VARCHAR(512) NULL,
    retry_reason VARCHAR(255) NULL,
    error_code VARCHAR(64) NULL,
    error_message VARCHAR(500) NULL,
    upstream_snapshot MEDIUMTEXT NULL,
    logs MEDIUMTEXT NULL,
    duration_ms INT UNSIGNED NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    finished_at TIMESTAMP NULL DEFAULT NULL,
    cdk_refunded TINYINT(1) NOT NULL DEFAULT 0,
    UNIQUE KEY uniq_gemini_order_no (order_no),
    KEY idx_gemini_cdk_id (cdk_code, id),
    KEY idx_gemini_status_updated (status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS gemini_card_fundings (
    funding_key VARCHAR(80) NOT NULL PRIMARY KEY,
    scope CHAR(64) NOT NULL,
    order_no VARCHAR(32) NOT NULL,
    plan_type VARCHAR(64) NOT NULL,
    card_id BIGINT UNSIGNED NOT NULL,
    funding_mode VARCHAR(16) NOT NULL DEFAULT 'diff',
    amount DECIMAL(14,2) NOT NULL,
    target_balance DECIMAL(14,2) NOT NULL,
    balance_before DECIMAL(14,2) NULL,
    balance_after DECIMAL(14,2) NULL,
    order_no_provider VARCHAR(128) NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'prepared',
    provider_status VARCHAR(32) NULL,
    message VARCHAR(255) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_gemini_funding_order (order_no),
    KEY idx_gemini_funding_card (scope, card_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
