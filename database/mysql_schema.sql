-- AMUL MySQL Schema (InnoDB, utf8mb4)
CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  phone VARCHAR(32) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  plain_password VARCHAR(255) NOT NULL DEFAULT '',
  referral_code VARCHAR(32) NOT NULL UNIQUE,
  referred_by INT NULL,
  first_deposit_counter INT NOT NULL DEFAULT 0,
  skip_auto_reassign_credits INT NOT NULL DEFAULT 0,
  vip_level VARCHAR(32) NOT NULL DEFAULT 'VIP0',
  balance DOUBLE NOT NULL DEFAULT 0,
  commission_balance DOUBLE NOT NULL DEFAULT 0,
  total_recharge DOUBLE NOT NULL DEFAULT 0,
  gateway_b_recharge_balance DOUBLE NOT NULL DEFAULT 0,
  total_withdraw DOUBLE NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  source_gateway VARCHAR(20) NOT NULL DEFAULT 'gateway_a',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_users_referred_by (referred_by),
  CONSTRAINT fk_users_referred_by FOREIGN KEY (referred_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS admins (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  token VARCHAR(128) PRIMARY KEY,
  principal_id INT NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'user',
  expires_at DATETIME NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sessions_principal (principal_id, role)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS plans (
  id INT AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(180) NOT NULL,
  price DOUBLE NOT NULL,
  daily_income DOUBLE NOT NULL,
  cycle_days INT NOT NULL,
  total_income DOUBLE NOT NULL,
  is_vip VARCHAR(16) NOT NULL DEFAULT 'no',
  image_url VARCHAR(255) NOT NULL,
  badge VARCHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  source_gateway VARCHAR(20) NOT NULL DEFAULT 'gateway_a',
  sort_order INT NOT NULL DEFAULT 0,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_plans (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  plan_id INT NOT NULL,
  plan_title VARCHAR(180) NOT NULL,
  amount DOUBLE NOT NULL,
  daily_income DOUBLE NOT NULL,
  cycle_days INT NOT NULL,
  days_credited INT NOT NULL DEFAULT 0,
  total_earned DOUBLE NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  source_gateway VARCHAR(20) NOT NULL DEFAULT 'gateway_a',
  last_credited_at DATETIME NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_user_plans_user (user_id),
  CONSTRAINT fk_user_plans_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_user_plans_plan FOREIGN KEY (plan_id) REFERENCES plans(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS deposits (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  amount DOUBLE NOT NULL,
  actual_amount DOUBLE NOT NULL DEFAULT 0,
  currency VARCHAR(16) NOT NULL DEFAULT 'INR',
  gateway VARCHAR(64) NOT NULL DEFAULT 'watchpay',
  utr_ref VARCHAR(128) NOT NULL DEFAULT '',
  mch_order_no VARCHAR(128) NOT NULL DEFAULT '',
  merchant_order_id VARCHAR(128) NULL,
  gateway_order_no VARCHAR(128) NOT NULL DEFAULT '',
  platform_order_id VARCHAR(128) NOT NULL DEFAULT '',
  pay_url TEXT NULL,
  raw_callback LONGTEXT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  admin_note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  completed_at DATETIME NULL,
  INDEX idx_deposits_user (user_id),
  INDEX idx_deposits_mch_order (mch_order_no),
  UNIQUE KEY uq_deposits_merchant_order_id (merchant_order_id),
  CONSTRAINT fk_deposits_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS withdrawals (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  amount DOUBLE NOT NULL,
  fee DOUBLE NOT NULL DEFAULT 0,
  net_amount DOUBLE NOT NULL,
  from_commission DOUBLE NOT NULL DEFAULT 0,
  currency VARCHAR(16) NOT NULL DEFAULT 'INR',
  gateway VARCHAR(64) NOT NULL DEFAULT 'manual',
  merchant_order_id VARCHAR(128) NULL,
  platform_order_id VARCHAR(128) NOT NULL DEFAULT '',
  utr VARCHAR(128) NOT NULL DEFAULT '',
  fail_reason VARCHAR(255) NOT NULL DEFAULT '',
  raw_callback LONGTEXT NULL,
  realname VARCHAR(120) NOT NULL,
  bank_account VARCHAR(64) NOT NULL,
  ifsc VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  admin_note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  completed_at DATETIME NULL,
  INDEX idx_withdrawals_user (user_id),
  UNIQUE KEY uq_withdrawals_merchant_order_id (merchant_order_id),
  CONSTRAINT fk_withdrawals_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bank_accounts (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL UNIQUE,
  realname VARCHAR(120) NOT NULL,
  bank_account VARCHAR(64) NOT NULL,
  ifsc VARCHAR(32) NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_bank_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS transactions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  source_user_id INT NULL,
  type VARCHAR(64) NOT NULL,
  category VARCHAR(64) NOT NULL,
  amount DOUBLE NOT NULL,
  balance_before DOUBLE NULL,
  balance_after DOUBLE NULL,
  reference_id VARCHAR(128) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'SUCCESS',
  direction VARCHAR(16) NOT NULL,
  description VARCHAR(255) NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_transactions_user (user_id, type),
  INDEX idx_transactions_source (source_user_id),
  CONSTRAINT fk_transactions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS checkin_codes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  min_reward DOUBLE NOT NULL DEFAULT 15,
  max_reward DOUBLE NOT NULL DEFAULT 500,
  fixed_reward DOUBLE NULL,
  is_active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS checkins (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  code VARCHAR(64) NOT NULL,
  reward DOUBLE NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_checkins_user (user_id),
  CONSTRAINT fk_checkins_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS mission_claims (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  tier_target INT NOT NULL,
  reward DOUBLE NOT NULL,
  claim_date VARCHAR(32) NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_mission_claim (user_id, tier_target, claim_date),
  CONSTRAINT fk_mission_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS gateway_b_config (
  id INT PRIMARY KEY DEFAULT 1,
  enabled TINYINT NOT NULL DEFAULT 0,
  split_pct INT NOT NULL DEFAULT 20,
  base_url VARCHAR(255) NOT NULL DEFAULT '',
  mch_id VARCHAR(100) NOT NULL DEFAULT '',
  payin_key VARCHAR(255) NOT NULL DEFAULT '',
  pay_type VARCHAR(32) NOT NULL DEFAULT '101',
  order_counter INT NOT NULL DEFAULT 0,
  approved_a_count INT NOT NULL DEFAULT 0,
  approved_b_count INT NOT NULL DEFAULT 0,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS gateway_b_orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  amount DOUBLE NOT NULL,
  mch_order_no VARCHAR(128) NOT NULL UNIQUE,
  gateway_order_no VARCHAR(128) NOT NULL DEFAULT '',
  utr_ref VARCHAR(128) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  admin_note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  INDEX idx_gwb_user (user_id),
  INDEX idx_gwb_status (status),
  CONSTRAINT fk_gwb_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS settings (
  `key` VARCHAR(100) PRIMARY KEY,
  value TEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS reassignment_logs (
  id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  old_upline_id INT NULL,
  new_upline_id INT NULL,
  trigger_type VARCHAR(32) NOT NULL,
  deposit_id INT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_reassign_user (user_id),
  CONSTRAINT fk_reassign_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
