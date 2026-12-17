-- Optional tenant-scoped department identifier on organization directory departments.

ALTER TABLE auth.org_department
  ADD COLUMN IF NOT EXISTS department_id TEXT;

CREATE INDEX IF NOT EXISTS idx_org_department_provider_department_id
  ON auth.org_department (external_provider, department_id)
  WHERE department_id IS NOT NULL;
