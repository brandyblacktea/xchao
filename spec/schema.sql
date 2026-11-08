-- X朝 网页版 · Postgres DDL（Neon / Supabase 通用）
-- 原则：world_text 为权威（Python dumps_world 原样文本，保留 int/float）；world_json 仅供查询/仪表盘。
-- 时间一律 timestamptz（存 UTC，界面按 Asia/Shanghai 显示）。

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_user (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text UNIQUE NOT NULL,
  display_name  text,
  role          text NOT NULL DEFAULT 'player' CHECK (role IN ('player','admin')),
  allowed       boolean NOT NULL DEFAULT false,          -- 白名单
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE save (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  name           text NOT NULL,
  rules_version  text NOT NULL,                          -- 冻结的规则版本（对应 Python 基线 git 提交）
  version        bigint NOT NULL DEFAULT 0,              -- 乐观锁，每次写 +1
  advance_mode   text NOT NULL DEFAULT 'off' CHECK (advance_mode IN ('off','lazy','background')),
  auto_on        boolean NOT NULL DEFAULT false,         -- 冗余自 world.auto，便于 Cron 查询
  last_kind      text,                                   -- act/open/tick/book/admin（空旬不可撤用）
  llm_budget_usd numeric(8,4) NOT NULL DEFAULT 0.20,     -- 每日预算（待确认）
  archived       boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX save_user_idx ON save(user_id) WHERE NOT archived;
CREATE INDEX save_auto_idx ON save(auto_on) WHERE auto_on AND NOT archived;
CREATE INDEX save_background_cron_idx ON save(updated_at) WHERE advance_mode = 'background' AND auto_on AND NOT archived;

CREATE TABLE world_state (
  save_id     uuid PRIMARY KEY REFERENCES save(id) ON DELETE CASCADE,
  turn        integer NOT NULL,
  date_label  text NOT NULL,                              -- 如「嘉靖二年九月上旬」
  world_text  text NOT NULL,                              -- 权威
  world_json  jsonb NOT NULL,                             -- 派生（int/float 区分会丢失，只读用途）
  abm_ref     text,                                       -- ABM 户级状态对象存储键（P2）
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE snapshot (                                   -- 对应 backups/，撤销用
  id          bigserial PRIMARY KEY,
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  turn        integer NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('act','open','tick','book','admin','import')),
  world_text  text NOT NULL,
  abm_ref     text,
  event_seq   bigint,                                     -- 该快照之后第一条 event_log.seq（撤销时作废其后）
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX snapshot_save_idx ON snapshot(save_id, id DESC);

CREATE TABLE event_log (                                  -- 对应 log.md（起居注），只追加
  id          bigserial PRIMARY KEY,
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  seq         bigint NOT NULL,                            -- 存档内序号
  turn        integer NOT NULL,
  kind        text NOT NULL,                              -- act/open/tick/book/undo/roster/zh/qi/param/policy/event
  line        text NOT NULL,                              -- 起居注行原文（与 Python 逐字节一致）
  res         jsonb,                                      -- 完整结算结果（判定/骰/变化/注/月账…）
  edict_text  text,                                       -- 原旨
  actor       text,
  report      text,                                       -- 旬报（LLM 或模板）
  report_src  text CHECK (report_src IN ('model','template','none')),
  voided      boolean NOT NULL DEFAULT false,             -- 被撤销
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (save_id, seq)
);
CREATE INDEX event_log_turn_idx ON event_log(save_id, turn);

CREATE TABLE memorial (                                   -- 奏章（上奏/票拟/批红/廷议/世外票拟/期·）
  id          text NOT NULL,                              -- E 编号或 R 回合·类·省
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  kind        text NOT NULL,                              -- zou/tingyi/piaoni/qi/renshi
  title       text NOT NULL,
  author      text NOT NULL,
  status      text NOT NULL CHECK (status IN ('queued','piao','pihong','liuzhong','throne','approved','rejected','expired','merged')),
  body        text,
  cmd         jsonb,                                      -- 拟办命令（准奏时由引擎执行）
  piao        text,                                       -- 票拟戏文
  pihong      text,                                       -- 批红戏文
  due         integer,                                    -- 余旬/余 tick
  merged_into text,
  turn_in     integer NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (save_id, id)
);
CREATE INDEX memorial_status_idx ON memorial(save_id, status);

CREATE TABLE inbox_item (                                 -- 对应 inbox/*.jsonl
  id          bigserial PRIMARY KEY,
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  to_name     text NOT NULL,
  lvl         smallint NOT NULL CHECK (lvl BETWEEN 0 AND 3),  -- 0 只记录 1 通知 2 会商 3 上奏
  kind        text NOT NULL,                              -- 路由类（灾/虏/…/期到）
  ref_id      text,                                       -- 事项/期约/奏章编号
  text        text NOT NULL,
  cc_silijian boolean NOT NULL DEFAULT false,
  turn        integer NOT NULL,
  woke_at     timestamptz,
  read_at     timestamptz,
  voided      boolean NOT NULL DEFAULT false
);
CREATE INDEX inbox_to_idx ON inbox_item(save_id, to_name, read_at);

CREATE TABLE npc_card (                                   -- 角色卡；save_id 为空 = 全局默认
  id          bigserial PRIMARY KEY,
  save_id     uuid REFERENCES save(id) ON DELETE CASCADE,
  name        text NOT NULL,
  persona     text,                                       -- 待确认（产品方提供）
  voice       text,
  self_ref    text,
  examples    jsonb NOT NULL DEFAULT '[]',
  tts         boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (save_id, name)
);

CREATE TABLE npc_memory (
  id          bigserial PRIMARY KEY,
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  name        text NOT NULL,
  turn_from   integer NOT NULL,
  turn_to     integer NOT NULL,
  summary     text NOT NULL,                              -- ≤300 字
  voided      boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX npc_memory_idx ON npc_memory(save_id, name, turn_to DESC);

CREATE TABLE tick_run (                                   -- 对应 ticks.jsonl；同槽幂等
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  slot        text NOT NULL,                              -- YYYY-MM-DD@早 / @12:00 / @19:00（上海日期）
  status      text NOT NULL CHECK (status IN ('running','done','skip_edict','missed','error')),
  turn_from   integer,
  turn_to     integer,
  woke        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (save_id, slot)
);

CREATE TABLE llm_usage (                                  -- 对应 pi_usage.jsonl
  id          bigserial PRIMARY KEY,
  save_id     uuid REFERENCES save(id) ON DELETE SET NULL,
  user_id     uuid REFERENCES app_user(id) ON DELETE SET NULL,
  stage       text NOT NULL,                              -- parse/open/report/npc_reply/npc_zou/piao/pihong/memory/audience
  model       text NOT NULL,
  tokens_in   integer NOT NULL DEFAULT 0,
  tokens_out  integer NOT NULL DEFAULT 0,
  cost_usd    numeric(10,6) NOT NULL DEFAULT 0,
  ms          integer,
  ok          boolean NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX llm_usage_day_idx ON llm_usage(save_id, created_at);

CREATE TABLE open_cache (                                 -- 对应 open_cache.json
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  key         char(16) NOT NULL,                          -- sha256("o1|"+规范化旨意)[:16]
  plan        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (save_id, key)
);

CREATE TABLE turn_snapshot (                              -- 仪表盘走势（每旬一行）
  save_id     uuid NOT NULL REFERENCES save(id) ON DELETE CASCADE,
  turn        integer NOT NULL,
  tc          numeric(10,1), nt numeric(10,1), grain numeric(10,1),
  minxin      smallint, beilu smallint, wokou smallint, dang smallint,
  prov        jsonb, fac jsonb, loy jsonb, soc jsonb,
  voided      boolean NOT NULL DEFAULT false,
  PRIMARY KEY (save_id, turn)
);

CREATE TABLE idempotency (                                -- 若不用 Redis，可用此表
  key         text PRIMARY KEY,
  user_id     uuid NOT NULL,
  response    jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
