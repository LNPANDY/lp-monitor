import Database from "better-sqlite3";
import { appEnv, dbPath } from "./config";
import { shouldAutoFlipPair } from "../v3/display-orientation";

export type DB = Database.Database;

let _db: DB | null = null;

export function getDb(): DB {
  if (_db) return _db;
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  _db = db;
  return db;
}

/**
 * 初始化所有表。幂等：用 IF NOT EXISTS。
 * 设计原则：chains / dexes / staking_contracts 全部可由用户在前端增删改，
 * wallets 关联 chain，positions 由扫描器自动发现并缓存最新状态。
 */

/** 安全新增列：已存在则跳过。用于数据库迁移兼容。 */
function safeAddColumn(db: DB, table: string, column: string, type: string) {
  try {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
  } catch {
    // 列已存在，忽略
  }
}

/**
 * push_states 重建迁移：老表 UNIQUE(position_id, alert_type) 无法区分
 * 仓位实体与收藏池实体（两者的 id 空间独立，可能撞号）。
 * 重建为 UNIQUE(entity_type, position_id, alert_type)，旧数据自动带 entity_type='position'。
 * 幂等：检测 entity_type 列存在即跳过。
 */
function migratePushStatesEntityType(db: DB) {
  const cols = db.prepare("PRAGMA table_info(push_states)").all() as { name: string }[];
  if (cols.some((c) => c.name === "entity_type")) return; // 已迁移
  try {
    db.exec(`
      CREATE TABLE push_states_new (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type   TEXT NOT NULL DEFAULT 'position',
        position_id   INTEGER NOT NULL,
        alert_type    TEXT NOT NULL,
        last_push_time TEXT   NOT NULL DEFAULT (datetime('now')),
        last_alert_state TEXT NOT NULL DEFAULT '',
        UNIQUE(entity_type, position_id, alert_type)
      );
      INSERT INTO push_states_new (entity_type, position_id, alert_type, last_push_time, last_alert_state)
        SELECT 'position', position_id, alert_type, last_push_time, COALESCE(last_alert_state, '') FROM push_states;
      DROP TABLE push_states;
      ALTER TABLE push_states_new RENAME TO push_states;
      CREATE INDEX IF NOT EXISTS idx_push_states_position ON push_states(position_id);
      CREATE INDEX IF NOT EXISTS idx_push_states_time ON push_states(last_push_time);
    `);
  } catch (e) {
    // 迁移失败不阻塞启动（表可能刚好被并发迁移）
    console.error("[db] push_states entity_type migration failed:", e);
  }
}

function migrate(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chains (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      key           TEXT    NOT NULL UNIQUE,        -- 'ethereum' / 'bsc' / 自定义
      name          TEXT    NOT NULL,               -- 显示名
      chain_id      INTEGER NOT NULL UNIQUE,        -- EVM chainId
      rpc_urls      TEXT    NOT NULL,               -- JSON 数组，多个做 failover
      explorer_url  TEXT    NOT NULL DEFAULT '',    -- https://etherscan.io
      symbol        TEXT    NOT NULL DEFAULT 'ETH', -- 原生代币符号
      enabled       INTEGER NOT NULL DEFAULT 1,
      is_default    INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS dexes (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref  INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      name          TEXT    NOT NULL,               -- 'Uniswap V3'
      type          TEXT    NOT NULL DEFAULT 'v3-fork', -- 适配器类型，第一版只支持 v3-fork
      factory       TEXT    NOT NULL,               -- V3 factory 地址
      npm           TEXT    NOT NULL,               -- NonfungiblePositionManager 地址
      enabled       INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, factory)
    );

    CREATE TABLE IF NOT EXISTS staking_contracts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref  INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      platform      TEXT    NOT NULL,               -- 平台名：'Uniswap V3 Staker' / 'Gamma' 等
      pair_label    TEXT    NOT NULL DEFAULT '',    -- 交易对/池描述：'WETH/USDC 0.05%'
      contract      TEXT    NOT NULL,               -- 质押合约地址
      read_type     TEXT    NOT NULL DEFAULT 'deposits_owner',
                      -- 'deposits_owner' : deposits(tokenId).owner
                      -- 'user_info_token' : userInfo/positions 映射，按合约自定义
      dex_id        INTEGER REFERENCES dexes(id) ON DELETE SET NULL,
      enabled       INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, contract)
    );

    CREATE TABLE IF NOT EXISTS wallets (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref  INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      address       TEXT    NOT NULL,
      label         TEXT    NOT NULL DEFAULT '',
      enabled       INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, address)
    );

    -- 仓位：由扫描器发现并缓存。chain+dex+token_id 唯一。
    CREATE TABLE IF NOT EXISTS positions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet_id       INTEGER NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
      chain_id_ref    INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      dex_id          INTEGER REFERENCES dexes(id) ON DELETE SET NULL,
      dex_name        TEXT    NOT NULL DEFAULT '',
      token_id        TEXT    NOT NULL,             -- NFT tokenId（字符串，避免大整数溢出）
      token0          TEXT    NOT NULL,
      token1          TEXT    NOT NULL,
      token0_symbol   TEXT    NOT NULL DEFAULT '',  -- ERC20 symbol，展示用
      token1_symbol   TEXT    NOT NULL DEFAULT '',
      fee             INTEGER NOT NULL DEFAULT 0,
      pool            TEXT    NOT NULL DEFAULT '',
      tick_lower      INTEGER NOT NULL DEFAULT 0,
      tick_upper      INTEGER NOT NULL DEFAULT 0,
      source          TEXT    NOT NULL DEFAULT 'direct',
                        -- 'direct' : 钱包直接持有
                        -- 'staking': 质押在 staking_contracts 中
      staker_contract TEXT    NOT NULL DEFAULT '',  -- source=staking 时记录
      staking_id      INTEGER REFERENCES staking_contracts(id) ON DELETE SET NULL,
      last_current_tick INTEGER NOT NULL DEFAULT 0,
      last_in_range   INTEGER NOT NULL DEFAULT 1,   -- 1=在区间内 0=越界
      last_price0     TEXT    NOT NULL DEFAULT '',  -- 整币单位价格（1 token0 = ? token1，已按 decimals 换算），便于展示
      last_liquidity  TEXT    NOT NULL DEFAULT '',  -- 当前 liquidity，0=已关闭
      last_checked_at TEXT    NOT NULL DEFAULT '',
      last_notified_at TEXT   NOT NULL DEFAULT '',  -- 上次告警时间，用于去重
      notify_state    TEXT    NOT NULL DEFAULT 'unknown',
                        -- 'unknown' | 'in_range' | 'out_of_range'
      created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, dex_name, token_id)
    );
    CREATE INDEX IF NOT EXISTS idx_positions_wallet ON positions(wallet_id);
    CREATE INDEX IF NOT EXISTS idx_positions_state ON positions(notify_state);

    CREATE TABLE IF NOT EXISTS alerts (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      position_id   INTEGER NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
      type          TEXT    NOT NULL,               -- 'out_of_range' | 're_in_range' | 'test'
      tick_at       INTEGER NOT NULL DEFAULT 0,
      message       TEXT    NOT NULL,
      channels      TEXT    NOT NULL DEFAULT '',    -- JSON: 成功推送的渠道列表
      sent_at       TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_sent ON alerts(sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_alerts_pos_sent ON alerts(position_id, sent_at DESC);

    -- token 元数据缓存：地址→符号/名称，扫描时按链读取并缓存，避免重复 RPC
    CREATE TABLE IF NOT EXISTS tokens (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      address     TEXT    NOT NULL,
      symbol      TEXT    NOT NULL DEFAULT '',
      name        TEXT    NOT NULL DEFAULT '',
      decimals    INTEGER NOT NULL DEFAULT 18,
      updated_at  TEXT    NOT NULL DEFAULT '',
      UNIQUE(chain_id_ref, address)
    );

    -- 应用设置（键值对，可动态修改，如扫描频率 cron 表达式）
    CREATE TABLE IF NOT EXISTS app_settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- CEX 报价匹配：链上 token 地址 → 币安交易对 symbol（如 0G token → '0GUSDT'）
    -- 用户在配置页手动为每个 token 配对计价货币（USDT/USDC 自选）
    -- fixed_price 非空时走固定价（如 USDC.e=1），不再查币安；quote 货币由 cex_symbol 的 quote 部分确定（如 USDT）
    CREATE TABLE IF NOT EXISTS token_symbols (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref  INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      token_addr    TEXT    NOT NULL,               -- 链上 token 合约地址（小写）
      token_symbol  TEXT    NOT NULL DEFAULT '',    -- 缓存的 ERC20 symbol，展示用
      cex_symbol    TEXT    NOT NULL,               -- 币安交易对 symbol，如 '0GUSDT'；固定价时此字段仅用于确定计价币种
      fixed_price   REAL,                            -- 固定价（如 USDC.e 填 1，计价 USDT）。非空时走固定价
      quote         TEXT    NOT NULL DEFAULT '',    -- 计价币种，如 'USDT'。固定价时必填；走币安时从 cex_symbol 推导
      inverted      INTEGER NOT NULL DEFAULT 0,     -- 翻转：1=取倒数（如币安只有 USDCUSDT，USDT token 配 USDCUSDT 并翻转）
      enabled       INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, token_addr)
    );

    -- 流动性快照缓存：手动触发「流动性分析」时写入，10 天过期，避免重复打 RPC
    CREATE TABLE IF NOT EXISTS liquidity_snapshots (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      position_id     INTEGER REFERENCES positions(id) ON DELETE CASCADE,  -- 功能1用（可为空）
      chain_id_ref    INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      pool_addr       TEXT    NOT NULL DEFAULT '',
      staker_addr     TEXT    NOT NULL DEFAULT '',     -- 场景B/probe 用
      token0_symbol   TEXT    NOT NULL DEFAULT '',
      token1_symbol   TEXT    NOT NULL DEFAULT '',
      total_token0    TEXT    NOT NULL DEFAULT '',     -- 区间内总流动性 token0 数量（可读字符串）
      total_token1    TEXT    NOT NULL DEFAULT '',
      mine_token0     TEXT    NOT NULL DEFAULT '',     -- 你自己的（场景A）
      mine_token1     TEXT    NOT NULL DEFAULT '',
      share           REAL    NOT NULL DEFAULT 0,      -- 你的占比 0~1
      price_low       TEXT    NOT NULL DEFAULT '',
      price_high      TEXT    NOT NULL DEFAULT '',
      price_label     TEXT    NOT NULL DEFAULT '',
      tick_lower      INTEGER NOT NULL DEFAULT 0,
      tick_upper      INTEGER NOT NULL DEFAULT 0,
      current_tick    INTEGER NOT NULL DEFAULT 0,
      position_count  INTEGER NOT NULL DEFAULT 0,
      payload         TEXT    NOT NULL DEFAULT '',     -- 完整 JSON 结果，前端直接渲染
      sampled_at      TEXT    NOT NULL DEFAULT '',
      expires_at      TEXT    NOT NULL DEFAULT ''      -- sampled_at + 10天
    );
    CREATE INDEX IF NOT EXISTS idx_liq_snap_pos ON liquidity_snapshots(position_id);
    CREATE INDEX IF NOT EXISTS idx_liq_snap_pool ON liquidity_snapshots(chain_id_ref, pool_addr, staker_addr);

    -- 流动性探针收藏：用户把常用的 chain+pool+staker 组合存下来，方便一键查询。
    CREATE TABLE IF NOT EXISTS liquidity_favorites (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref  INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      label         TEXT    NOT NULL DEFAULT '',   -- 自定义备注，如 '0G/WETH 0.3% 主池'
      pool_addr     TEXT    NOT NULL,             -- V3 池子地址（小写）
      staker_addr   TEXT    NOT NULL DEFAULT '',  -- 可选 vault/质押地址（小写）
      npm_addr      TEXT    NOT NULL DEFAULT '',  -- 可选 NPM 地址（留空则按链取第一个 v3-fork）
      sort_order    INTEGER NOT NULL DEFAULT 0,   -- 排序权重，越大越靠前
      token0        TEXT    NOT NULL DEFAULT '',  -- 池子 token0 地址（小写）
      token1        TEXT    NOT NULL DEFAULT '',  -- 池子 token1 地址（小写）
      token0_symbol TEXT    NOT NULL DEFAULT '',  -- token0 的 symbol，用于显示
      token1_symbol TEXT    NOT NULL DEFAULT '',  -- token1 的 symbol，用于显示
      monitor_cex   INTEGER NOT NULL DEFAULT 0,   -- 快速扫描监控开关
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, pool_addr, staker_addr)
    );
    CREATE INDEX IF NOT EXISTS idx_liq_fav_chain ON liquidity_favorites(chain_id_ref);

    -- 交易对翻转偏好（独立于 positions 表，钱包/链删除重建后仍可恢复）
    -- 唯一键: chain_id_ref + dex_name + token0 + token1（查询时按 chain_id_ref + token0 + token1 全局共享翻转）
    CREATE TABLE IF NOT EXISTS pair_flips (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref  INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      dex_name      TEXT    NOT NULL,
      token0        TEXT    NOT NULL,
      token1        TEXT    NOT NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, dex_name, token0, token1)
    );

    -- 仓位真实成本与已领取手续费台账（支持自动链上追溯 + 手动校准）
    CREATE TABLE IF NOT EXISTS position_cost_basis (
      position_id        INTEGER PRIMARY KEY REFERENCES positions(id) ON DELETE CASCADE,
      entry_tx_hash      TEXT    NOT NULL DEFAULT '',
      entry_timestamp    INTEGER NOT NULL DEFAULT 0,   -- 开仓 UTC 毫秒时间戳
      entry_amt0         REAL    NOT NULL DEFAULT 0,   -- 净投入 token0（开仓 + 加仓 - 撤回本金）
      entry_amt1         REAL    NOT NULL DEFAULT 0,   -- 净投入 token1
      entry_price0_usd   REAL    NOT NULL DEFAULT 0,   -- 开仓时 token0 历史 USD 单价
      entry_price1_usd   REAL    NOT NULL DEFAULT 0,   -- 开仓时 token1 历史 USD 单价
      entry_value_usd    REAL    NOT NULL DEFAULT 0,   -- 开仓投入总 USD 价值（含加减仓净变动）
      claimed_fees0      REAL    NOT NULL DEFAULT 0,   -- 累计已领取手续费 token0
      claimed_fees1      REAL    NOT NULL DEFAULT 0,   -- 累计已领取手续费 token1
      claimed_fees_usd   REAL    NOT NULL DEFAULT 0,   -- 累计已领取手续费按领取时 USD 折算
      last_synced_block  INTEGER NOT NULL DEFAULT 0,   -- 已同步到的区块号（用于增量查后续领费/加减仓）
      source             TEXT    NOT NULL DEFAULT 'auto', -- 'onchain' | 'snapshot' | 'manual'
      updated_at         TEXT    NOT NULL DEFAULT (datetime('now'))
    );

    -- CEX 差价预警静音（按 token 对，不区分 DEX，同一 token0/token1 跨 DEX 共享）
    CREATE TABLE IF NOT EXISTS cex_alert_mutes (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id_ref  INTEGER NOT NULL REFERENCES chains(id) ON DELETE CASCADE,
      token0        TEXT    NOT NULL,
      token1        TEXT    NOT NULL,
      created_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      UNIQUE(chain_id_ref, token0, token1)
    );

    -- 推送状态记录：用于控制相同告警的推送频次，避免重复推送
    -- entity_type 区分实体：'position'=仓位 | 'fav_pool'=流动性探针收藏池
    -- position_id 列语义为实体 id（仓位 id 或收藏 id）
    CREATE TABLE IF NOT EXISTS push_states (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type   TEXT NOT NULL DEFAULT 'position',
      position_id   INTEGER NOT NULL,
      alert_type    TEXT NOT NULL,               -- 'cex_price' | 'tick_move' | 'out_of_range' | 're_in_range' | 'closed' | 'fav_cex_price'
      last_push_time TEXT   NOT NULL DEFAULT (datetime('now')),
      last_alert_state TEXT NOT NULL DEFAULT '',
      UNIQUE(entity_type, position_id, alert_type)
    );
    CREATE INDEX IF NOT EXISTS idx_push_states_position ON push_states(position_id);
    CREATE INDEX IF NOT EXISTS idx_push_states_time ON push_states(last_push_time);

    -- OKX X-Liquidity 多仓位真实总收益台账（记录总入金、买RWA成本、提现回笼、已领LP手续费、OKX奖励金）
    CREATE TABLE IF NOT EXISTS okx_xlayer_ledger_entries (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet_address TEXT    NOT NULL DEFAULT '',
      entry_type     TEXT    NOT NULL,               -- 'deposit' | 'withdraw' | 'rwa_buy_cost' | 'lp_fee_realized' | 'okx_bonus'
      amount_usd     REAL    NOT NULL DEFAULT 0,     -- USD 金额（正数）
      pool_name      TEXT    NOT NULL DEFAULT '',    -- 可选关联池子，如 'GMEx-USDC'
      token_id       TEXT    NOT NULL DEFAULT '',    -- 可选关联 NFT tokenId
      note           TEXT    NOT NULL DEFAULT '',    -- 备注（如：转入 USDC、平仓实收、领取第6期 USDG）
      occurred_at    TEXT    NOT NULL DEFAULT (datetime('now')),
      created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_okx_ledger_wallet ON okx_xlayer_ledger_entries(wallet_address, occurred_at DESC);

    -- OKX X-Liquidity 单池奖励定时探测快照（每 10 分钟后台探测，记录每次增量，供 24h 逐小时 & 每日统计）
    CREATE TABLE IF NOT EXISTS okx_reward_snapshots (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet        TEXT    NOT NULL,
      investment_id INTEGER NOT NULL,
      pool_name     TEXT    NOT NULL DEFAULT '',
      pool_address  TEXT    NOT NULL DEFAULT '',
      unclaimed_usd REAL    NOT NULL DEFAULT 0,
      claimed_usd   REAL    NOT NULL DEFAULT 0,
      total_usd     REAL    NOT NULL DEFAULT 0,
      delta_usd     REAL    NOT NULL DEFAULT 0,
      tokens_json   TEXT    NOT NULL DEFAULT '[]',
      sampled_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_okx_rew_snap_key_ts ON okx_reward_snapshots(wallet, investment_id, sampled_at DESC);
  `);

  // 兼容已有数据库：新增列用 ADD COLUMN（忽略已存在的错误）
  safeAddColumn(db, "positions", "last_liquidity", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "positions", "token0_symbol", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "positions", "token1_symbol", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "push_states", "last_alert_state", "TEXT NOT NULL DEFAULT ''");
  // liquidity_favorites 表新增 token 地址与 symbol 字段
  safeAddColumn(db, "liquidity_favorites", "token0", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "liquidity_favorites", "token1", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "liquidity_favorites", "token0_symbol", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "liquidity_favorites", "token1_symbol", "TEXT NOT NULL DEFAULT ''");
  // pair_flip: 0=原始token0/token1, 1=用户翻转为token1/token0
  safeAddColumn(db, "positions", "pair_flip", "INTEGER NOT NULL DEFAULT 0");
  // tick 波动预警：上次扫描时 tick 距区间边界的相对位置（百分比 0~1）
  safeAddColumn(db, "positions", "last_margin_lower", "REAL NOT NULL DEFAULT 0");
  safeAddColumn(db, "positions", "last_margin_upper", "REAL NOT NULL DEFAULT 0");
  // CEX 报价对比：上次扫描时该仓位 token 对应的币安参考价（JSON 字符串，存 token0/token1 的报价）
  safeAddColumn(db, "positions", "last_cex_price", "TEXT NOT NULL DEFAULT ''");
  // token_symbols 固定价支持：USDC.e 这类恒定价格 token（如 =1 USDT），不再查币安
  safeAddColumn(db, "token_symbols", "fixed_price", "REAL");
  safeAddColumn(db, "token_symbols", "quote", "TEXT NOT NULL DEFAULT ''");
  // token_symbols 翻转支持：币安只有 USDCUSDT 没有 USDTUSDC，USDT token 配 USDCUSDT 并翻转取倒数
  safeAddColumn(db, "token_symbols", "inverted", "INTEGER NOT NULL DEFAULT 0");
  // staking_contracts 关联 DEX：合约直查时需要知道用哪个 DEX 的 NPM ABI
  safeAddColumn(db, "staking_contracts", "dex_id", "INTEGER REFERENCES dexes(id) ON DELETE SET NULL");
  // liquidity_favorites 快速扫描监控开关：加入后每次合并扫描对该池做 CEX 价差对比
  safeAddColumn(db, "liquidity_favorites", "monitor_cex", "INTEGER NOT NULL DEFAULT 0");
  // dexes 表 Uniswap v4 支持：StateView lens 合约地址（v4 池状态读取，跨链地址不同需配置）
  safeAddColumn(db, "dexes", "stateview", "TEXT NOT NULL DEFAULT ''");
  // dexes 表 QuoterV2 地址：代币兑换报价用（V3 fork 单跳报价）
  safeAddColumn(db, "dexes", "quoter", "TEXT NOT NULL DEFAULT ''");
  // token_symbols 稳定币标记：兑换报价时用该代币的 CEX 报价做参考对比
  safeAddColumn(db, "token_symbols", "is_stable", "INTEGER NOT NULL DEFAULT 0");
  // dexes 表 SwapRouter 地址：代币兑换执行用（router02=struct 签名 / swaprouter=平铺签名，二者填其一）
  safeAddColumn(db, "dexes", "router02", "TEXT NOT NULL DEFAULT ''");
  safeAddColumn(db, "dexes", "swaprouter", "TEXT NOT NULL DEFAULT ''");
  // position_cost_basis 表 OKX Boost 活动奖励追踪（支持按 OKX 账户 totalRewardUsd 自动增量同步 + 手动校准）
  safeAddColumn(db, "position_cost_basis", "okx_bonus_baseline_usd", "REAL NOT NULL DEFAULT -1");
  safeAddColumn(db, "position_cost_basis", "okx_bonus_manual_usd", "REAL NOT NULL DEFAULT 0");

  // push_states 重建迁移：加 entity_type 区分仓位/收藏池实体
  migratePushStatesEntityType(db);

  seedDefaults(db);
}

/**
 * 统一查询交易对是否已翻转（按 chain_id_ref + token0 + token1 跨模块全局一致）。
 * 同时检查 pair_flips 表与 positions 表；若该交易对从未出现过且底层是「稳定币/不稳定币」（如 USDC.e/WETH），
 * 则自动初始化为翻转状态（统一为「不稳定币/稳定币」口径），同时完全保留后续手动切换翻转的能力。
 */
export function isPairFlipped(
  chainIdRef: number,
  token0: string,
  token1: string,
  sym0?: string,
  sym1?: string
): boolean {
  if (!chainIdRef || !token0 || !token1) return false;
  const db = getDb();
  const t0 = token0.trim().toLowerCase();
  const t1 = token1.trim().toLowerCase();
  const row = db
    .prepare("SELECT 1 FROM pair_flips WHERE chain_id_ref=? AND LOWER(token0)=? AND LOWER(token1)=? LIMIT 1")
    .get(chainIdRef, t0, t1);
  if (row) return true;
  const anyPos = db
    .prepare("SELECT pair_flip FROM positions WHERE chain_id_ref=? AND LOWER(token0)=? AND LOWER(token1)=? ORDER BY id DESC LIMIT 1")
    .get(chainIdRef, t0, t1) as { pair_flip: number } | undefined;
  if (anyPos) return anyPos.pair_flip === 1;

  // 首次遇到的新池：若底层 token0 为稳定币且 token1 为不稳定币，默认自动翻转为「不稳定币/稳定币」
  const s0 =
    sym0 ||
    (db
      .prepare("SELECT symbol FROM tokens WHERE chain_id_ref=? AND LOWER(address)=? LIMIT 1")
      .get(chainIdRef, t0) as { symbol?: string } | undefined)?.symbol ||
    "";
  const s1 =
    sym1 ||
    (db
      .prepare("SELECT symbol FROM tokens WHERE chain_id_ref=? AND LOWER(address)=? LIMIT 1")
      .get(chainIdRef, t1) as { symbol?: string } | undefined)?.symbol ||
    "";
  if (shouldAutoFlipPair(s0, s1)) {
    db.prepare(
      "INSERT OR IGNORE INTO pair_flips (chain_id_ref, dex_name, token0, token1) VALUES (?,?,?,?)"
    ).run(chainIdRef, "", t0, t1);
    return true;
  }
  return false;
}

/**
 * 统一设置交易对翻转状态（按 chain_id_ref + token0 + token1 跨仓位、探针、建仓面板同步更新）。
 */
export function setPairFlip(
  chainIdRef: number,
  token0: string,
  token1: string,
  flip: boolean,
  dexName = ""
): void {
  if (!chainIdRef || !token0 || !token1) return;
  const db = getDb();
  const t0 = token0.trim().toLowerCase();
  const t1 = token1.trim().toLowerCase();
  const flipVal = flip ? 1 : 0;
  const tx = db.transaction(() => {
    if (flip) {
      db.prepare(
        "INSERT OR IGNORE INTO pair_flips (chain_id_ref, dex_name, token0, token1) VALUES (?,?,?,?)"
      ).run(chainIdRef, dexName || "", t0, t1);
    } else {
      db.prepare(
        "DELETE FROM pair_flips WHERE chain_id_ref=? AND LOWER(token0)=? AND LOWER(token1)=?"
      ).run(chainIdRef, t0, t1);
    }
    db.prepare(
      "UPDATE positions SET pair_flip=? WHERE chain_id_ref=? AND LOWER(token0)=? AND LOWER(token1)=?"
    ).run(flipVal, chainIdRef, t0, t1);
  });
  tx();
}

/** 初始化默认设置 */
function seedDefaultSettings(db: DB) {
  const defaultSettings = [
    { key: "push_cooldown_minutes", value: "2" }, // 推送冷却时间（分钟），默认2分钟
    { key: "cooldown_out_of_range", value: "30" }, // 越界告警冷却（分钟）
    { key: "cooldown_re_in_range", value: "30" }, // 恢复区间告警冷却（分钟）
    { key: "cooldown_cex_price", value: "2" }, // CEX 差价告警冷却（分钟）
    { key: "cooldown_tick_move", value: "10" }, // tick 波动告警冷却（分钟）
  ];
  
  for (const setting of defaultSettings) {
    try {
      db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)").run(setting.key, setting.value);
    } catch {
      // 设置已存在，忽略
    }
  }
}

/** 内置 Ethereum 主网作为默认链 + Uniswap V3 作为默认 DEX。用户可自行扩展。 */
function seedDefaults(db: DB) {
  const hasChain = db.prepare("SELECT COUNT(*) c FROM chains WHERE key=?").get("ethereum") as { c: number };
  if (hasChain.c === 0) {
    const rpcUrls = JSON.stringify([
      "https://eth.llamarpc.com",
      "https://rpc.ankr.com/eth",
      "https://cloudflare-eth.com",
    ]);
    db.prepare(
      `INSERT INTO chains (key, name, chain_id, rpc_urls, explorer_url, symbol, enabled, is_default)
       VALUES (?, 'Ethereum', 1, ?, 'https://etherscan.io', 'ETH', 1, 1)`
    ).run("ethereum", rpcUrls);

    const chainRow = db.prepare("SELECT id FROM chains WHERE key=?").get("ethereum") as { id: number };
    // Uniswap V3 官方地址
    db.prepare(
      `INSERT INTO dexes (chain_id_ref, name, type, factory, npm, enabled)
       VALUES (?, 'Uniswap V3', 'v3-fork', '0x1F98431c8aD98523631AE4a59f267346ea31F984', '0xC36442b4a4522E871399CD717aBDD847Ab11FE88', 1)`
    ).run(chainRow.id);
  }

  // 幂等补齐 X Layer (Chain ID 196) 及 Uniswap V3 DEX（支持 OKX X-Liquidity 仓位监控与一键撤池）
  const hasXLayer = db
    .prepare("SELECT id FROM chains WHERE chain_id=? OR key=? LIMIT 1")
    .get(196, "xlayer") as { id: number } | undefined;
  let xlayerChainIdRef = hasXLayer?.id;
  if (!xlayerChainIdRef) {
    const xlayerRpcs = JSON.stringify([
      "https://rpc.xlayer.tech",
      "https://xlayerrpc.okx.com",
    ]);
    const info = db
      .prepare(
        `INSERT INTO chains (key, name, chain_id, rpc_urls, explorer_url, symbol, enabled, is_default)
         VALUES ('xlayer', 'X Layer', 196, ?, 'https://www.oklink.com/zh-hans/x-layer', 'OKB', 1, 0)`
      )
      .run(xlayerRpcs);
    xlayerChainIdRef = Number(info.lastInsertRowid);
  }
  if (xlayerChainIdRef) {
    db.prepare(
      `INSERT OR IGNORE INTO dexes (chain_id_ref, name, type, factory, npm, enabled)
       VALUES (?, 'Uniswap V3', 'v3-fork', '0x4b2ab38dbf28d31d467aa8993f6c2585981d6804', '0x315e413a11ab0df498ef83873012430ca36638ae', 1)`
    ).run(xlayerChainIdRef);
  }

  seedDefaultSettings(db);
}

export function closeDb() {
  if (_db) {
    _db.close();
    _db = null;
  }
}

// 触发 appEnv 引用以提示缺失关键配置（目前都可选）
void appEnv;
