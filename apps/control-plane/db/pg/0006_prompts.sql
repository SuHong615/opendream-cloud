-- 0006_prompts.sql — PostgreSQL translation of db/migrations/0006_prompts.sql.
CREATE TABLE IF NOT EXISTS prompts (
  id text PRIMARY KEY,
  org_id text REFERENCES orgs(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  content text NOT NULL,
  variables jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  model_ref text,
  created_by text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prompts_org ON prompts (org_id, updated_at);

INSERT INTO prompts (id, org_id, name, description, content, variables, tags, model_ref, created_by, created_at, updated_at)
VALUES
  ('prompt-system-invoice', NULL, '发票信息抽取', '从发票文本抽取结构化字段，输出 JSON。',
   '你是财务票据抽取助手。请从以下文本中抽取 invoice_no、date、amount、tax、vendor，仅输出 JSON：' || E'\n' || '{{text}}',
   '["text"]'::jsonb, '["finance","extraction"]'::jsonb, 'default-coding', 'system', 1794096000000, 1794096000000),
  ('prompt-system-support', NULL, '客服问题分诊', '对客户问题分类并给出处理建议。',
   '你是企业客服分诊助手。将问题分为 billing/technical/account/other，给出优先级与建议回复：' || E'\n' || '{{question}}',
   '["question"]'::jsonb, '["support","triage"]'::jsonb, 'default-coding', 'system', 1794096000000, 1794096000000),
  ('prompt-system-code-review', NULL, '代码审查', '按团队规范审查代码变更。',
   '你是资深代码审查员。请审查以下 diff，输出阻塞问题、建议与风险等级：' || E'\n' || '{{diff}}',
   '["diff"]'::jsonb, '["sdlc","review"]'::jsonb, 'default-coding', 'system', 1794096000000, 1794096000000),
  ('prompt-system-sql', NULL, 'SQL 生成', '根据业务问题生成安全 SQL。',
   '你是数据分析助手。根据表结构 {{schema}} 与问题 {{question}} 生成只读 SQL，禁止 DDL/DML。',
   '["schema","question"]'::jsonb, '["data","sql"]'::jsonb, 'default-coding', 'system', 1794096000000, 1794096000000)
ON CONFLICT (id) DO NOTHING;
