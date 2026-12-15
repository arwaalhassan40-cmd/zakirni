-- ذكّرني — مخطط قاعدة البيانات (PostgreSQL 15 أو أحدث)
-- يشغَّل مرة واحدة على قاعدة فارغة بمستخدم مالك (ليس مستخدم الـ API):
--   psql -v ON_ERROR_STOP=1 -d zakkirni -f zakkirni_schema.sql
--
-- اصطلاحات:
--   *_local : توقيت "على الساعة" (timestamp) ومعه المنطقة الزمنية. للمواعيد المتكررة.
--   *_at    : لحظة حقيقية (timestamptz) تخزن UTC.
--   المبالغ : أعداد صحيحة بأجزاء المئة (amount_minor). SYP هي الليرة الجديدة.
--   المعرفات: UUID يمكن أن يولدها الهاتف دون اتصال.

BEGIN;

CREATE SCHEMA app;

-- ========== الأنواع ==========
CREATE TYPE app.repeat_kind     AS ENUM ('once','daily','weekly','monthly','yearly','weekdays','every_n_days');
CREATE TYPE app.priority_level  AS ENUM ('normal','important');
CREATE TYPE app.log_action      AS ENUM ('done','snoozed','skipped','cancelled');
CREATE TYPE app.currency_code   AS ENUM ('SYP','USD','TRY','EUR');
CREATE TYPE app.family_role     AS ENUM ('manager','member','child');
CREATE TYPE app.member_status   AS ENUM ('invited','active','removed');
CREATE TYPE app.plan_kind       AS ENUM ('free','individual','family','school');
CREATE TYPE app.sub_status      AS ENUM ('trial','active','past_due','cancelled','expired');

-- ========== المستخدمون والدخول ==========
CREATE TABLE app.users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name   text NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 100),
  phone          text UNIQUE CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  email          text CHECK (email LIKE '%_@_%'),
  birth_year     smallint CHECK (birth_year BETWEEN 1900 AND 2100),
  is_child       boolean NOT NULL DEFAULT false,
  guardian_id    uuid REFERENCES app.users(id) ON DELETE CASCADE,
  language       text NOT NULL DEFAULT 'ar',
  country        char(2) NOT NULL DEFAULT 'SY',
  timezone       text NOT NULL DEFAULT 'Asia/Damascus',
  avatar_file_id uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  last_active_at timestamptz,
  deletion_requested_at timestamptz,
  -- حساب الطفل لا يوجد دون ولي أمر، وغيره يحتاج هاتفاً أو بريداً.
  CHECK ((is_child AND guardian_id IS NOT NULL) OR
         (NOT is_child AND (phone IS NOT NULL OR email IS NOT NULL)))
);
CREATE UNIQUE INDEX users_email_uq ON app.users (lower(email));

CREATE TABLE app.user_settings (
  user_id        uuid PRIMARY KEY REFERENCES app.users(id) ON DELETE CASCADE,
  dialect        text NOT NULL DEFAULT 'ar-SY',
  snooze_minutes smallint NOT NULL DEFAULT 10 CHECK (snooze_minutes BETWEEN 1 AND 1440),
  max_repeats    smallint NOT NULL DEFAULT 3 CHECK (max_repeats BETWEEN 0 AND 20),
  sound          text,
  muted_sections text[] NOT NULL DEFAULT '{}',
  paused_until   timestamptz,
  backup_enabled boolean NOT NULL DEFAULT false,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.auth_identities (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  provider    text NOT NULL CHECK (provider IN ('phone','email','google','apple')),
  subject     text NOT NULL,
  secret_hash text,            -- argon2/bcrypt، لا كلمة مرور صريحة أبداً
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, subject)
);

CREATE TABLE app.otp_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  destination text NOT NULL,
  code_hash   text NOT NULL,
  attempts    smallint NOT NULL DEFAULT 0 CHECK (attempts <= 5),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON app.otp_codes (destination, created_at DESC);

CREATE TABLE app.devices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  platform    text NOT NULL CHECK (platform IN ('android','ios')),
  push_token  text UNIQUE,
  app_version text,
  last_sync_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);

CREATE TABLE app.sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  refresh_hash text NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.files (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  storage_key text NOT NULL UNIQUE,
  mime_type   text NOT NULL,
  size_bytes  integer NOT NULL CHECK (size_bytes > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
ALTER TABLE app.users ADD FOREIGN KEY (avatar_file_id)
  REFERENCES app.files(id) ON DELETE SET NULL;

-- ========== التذكيرات ==========
CREATE TABLE app.reminders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  title         text NOT NULL CHECK (length(trim(title)) > 0),
  description   text NOT NULL DEFAULT '',
  category      text NOT NULL DEFAULT 'other'
                CHECK (category IN ('appointment','task','medicine','bill','occasion','study','other')),
  start_local   timestamp NOT NULL,
  timezone      text NOT NULL DEFAULT 'Asia/Damascus',
  repeat        app.repeat_kind NOT NULL DEFAULT 'once',
  interval_n    smallint NOT NULL DEFAULT 1 CHECK (interval_n >= 1),
  weekdays      smallint[] NOT NULL DEFAULT '{}'      -- 1 الاثنين .. 7 الأحد
                CHECK (weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  until_local   timestamp,
  priority      app.priority_level NOT NULL DEFAULT 'normal',
  sound         text,
  pre_alert_minutes integer NOT NULL DEFAULT 0 CHECK (pre_alert_minutes >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  UNIQUE (id, user_id),
  CHECK (repeat <> 'weekdays' OR cardinality(weekdays) > 0),
  CHECK (until_local IS NULL OR until_local >= start_local)
);

-- ========== المواعيد ==========
CREATE TABLE app.events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  title       text NOT NULL,
  kind        text NOT NULL DEFAULT 'personal'
              CHECK (kind IN ('personal','work','medical','social','government','travel')),
  location    text,
  notes       text NOT NULL DEFAULT '',
  reminder_id uuid,          -- التكرار والتنبيه المسبق في جدول reminders
  ends_local  timestamp,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  UNIQUE (id, user_id),
  FOREIGN KEY (reminder_id, user_id) REFERENCES app.reminders(id, user_id) ON DELETE CASCADE
);

-- ========== المهام ==========
CREATE TABLE app.tasks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  title        text NOT NULL,
  category     text NOT NULL DEFAULT 'other'
               CHECK (category IN ('work','home','shopping','study','personal','other')),
  priority     app.priority_level NOT NULL DEFAULT 'normal',
  due_local    timestamp,
  reminder_id  uuid,
  completed_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (id, user_id),
  FOREIGN KEY (reminder_id, user_id) REFERENCES app.reminders(id, user_id) ON DELETE CASCADE
);

CREATE TABLE app.task_steps (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL,
  task_id    uuid NOT NULL,
  title      text NOT NULL,
  position   smallint NOT NULL DEFAULT 0,
  done       boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (task_id, user_id) REFERENCES app.tasks(id, user_id) ON DELETE CASCADE
);

-- ========== المناسبات ==========
CREATE TABLE app.occasions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  title          text NOT NULL,
  person         text,
  kind           text NOT NULL DEFAULT 'other'
                 CHECK (kind IN ('birthday','wedding','engagement','anniversary','holiday','family','other')),
  date           date NOT NULL,
  repeats_yearly boolean NOT NULL DEFAULT true,
  remind_days_before smallint NOT NULL DEFAULT 1 CHECK (remind_days_before BETWEEN 0 AND 60),
  photo_file_id  uuid,
  notes          text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  FOREIGN KEY (photo_file_id, user_id) REFERENCES app.files(id, user_id)
    ON DELETE SET NULL (photo_file_id)
);

-- ========== الديون ==========
CREATE TABLE app.debts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  person       text NOT NULL,
  owed_to_me   boolean NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency     app.currency_code NOT NULL DEFAULT 'SYP',
  debt_date    date NOT NULL DEFAULT current_date,
  due_date     date,
  phone        text,
  notes        text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (id, user_id)
);

CREATE TABLE app.debt_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL,
  debt_id         uuid NOT NULL,
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),
  paid_on         date NOT NULL DEFAULT current_date,
  receipt_file_id uuid,
  notes           text NOT NULL DEFAULT '',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  FOREIGN KEY (debt_id, user_id) REFERENCES app.debts(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (receipt_file_id, user_id) REFERENCES app.files(id, user_id)
    ON DELETE SET NULL (receipt_file_id)
);

-- ========== الفواتير والأقساط ==========
CREATE TABLE app.bills (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  name         text NOT NULL,
  kind         text NOT NULL DEFAULT 'other'
               CHECK (kind IN ('electricity','water','internet','phone','rent','installment','subscription','other')),
  amount_minor bigint CHECK (amount_minor > 0),      -- فارغ إذا كان المبلغ يتغير
  currency     app.currency_code NOT NULL DEFAULT 'SYP',
  first_due    date NOT NULL,
  every_months smallint CHECK (every_months BETWEEN 1 AND 24),  -- فارغ = مرة واحدة
  end_date     date,
  remind_days_before smallint NOT NULL DEFAULT 1 CHECK (remind_days_before BETWEEN 0 AND 60),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  UNIQUE (id, user_id),
  CHECK (end_date IS NULL OR end_date >= first_due)
);

CREATE TABLE app.bill_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL,
  bill_id         uuid NOT NULL,
  due_date        date NOT NULL,            -- الاستحقاق الذي تغطيه الدفعة
  amount_minor    bigint CHECK (amount_minor > 0),
  paid_at         timestamptz NOT NULL DEFAULT now(),
  receipt_file_id uuid,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bill_id, due_date),
  FOREIGN KEY (bill_id, user_id) REFERENCES app.bills(id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (receipt_file_id, user_id) REFERENCES app.files(id, user_id)
    ON DELETE SET NULL (receipt_file_id)
);

-- ========== الأدوية ==========
CREATE TABLE app.medications (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  name           text NOT NULL,
  dose_text      text NOT NULL,             -- كما وصفها الطبيب، دون تفسير
  units_per_dose numeric(8,2) NOT NULL DEFAULT 1 CHECK (units_per_dose > 0),
  stock_units    numeric(10,2),             -- يحدّثه السيرفر من سجل الجرعات
  start_date     date NOT NULL,
  end_date       date,
  every_days     smallint NOT NULL DEFAULT 1 CHECK (every_days >= 1),
  photo_file_id  uuid,
  notes          text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,
  UNIQUE (id, user_id),
  CHECK (end_date IS NULL OR end_date >= start_date),
  FOREIGN KEY (photo_file_id, user_id) REFERENCES app.files(id, user_id)
    ON DELETE SET NULL (photo_file_id)
);

CREATE TABLE app.medication_schedules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  medication_id uuid NOT NULL,
  time_of_day   time NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  UNIQUE (id, user_id),
  UNIQUE (medication_id, time_of_day),
  FOREIGN KEY (medication_id, user_id) REFERENCES app.medications(id, user_id) ON DELETE CASCADE
);

-- غياب السجل لا يعني أن الجرعة لم تؤخذ، بل أنها لم تؤكد.
CREATE TABLE app.medication_logs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL,
  schedule_id      uuid NOT NULL,
  occurrence_local timestamp NOT NULL,
  action           app.log_action NOT NULL,
  snoozed_until    timestamptz,
  acted_at         timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (schedule_id, occurrence_local),
  CHECK ((action = 'snoozed') = (snoozed_until IS NOT NULL)),
  FOREIGN KEY (schedule_id, user_id) REFERENCES app.medication_schedules(id, user_id) ON DELETE CASCADE
);

-- ========== سجل التذكيرات ==========
CREATE TABLE app.reminder_logs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL,
  reminder_id      uuid NOT NULL,
  occurrence_local timestamp NOT NULL,
  action           app.log_action NOT NULL,
  snoozed_until    timestamptz,
  acted_at         timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reminder_id, occurrence_local),
  CHECK ((action = 'snoozed') = (snoozed_until IS NOT NULL)),
  FOREIGN KEY (reminder_id, user_id) REFERENCES app.reminders(id, user_id) ON DELETE CASCADE
);

-- ========== ذكّرني مدرستي ==========
CREATE TABLE app.school_profiles (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,  -- ولي الأمر
  student_user_id uuid REFERENCES app.users(id) ON DELETE SET NULL,
  student_name    text NOT NULL,
  grade           text NOT NULL,
  school_name     text,
  school_days     smallint[] NOT NULL DEFAULT '{7,1,2,3,4}',
  leave_time      time,
  return_time     time,
  guardian_name   text,
  guardian_consent_at timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  CHECK (school_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[])
);

CREATE TABLE app.school_subjects (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES app.school_profiles(id) ON DELETE CASCADE,
  name       text NOT NULL,
  teacher    text,
  color      char(7) NOT NULL DEFAULT '#1F5EFF' CHECK (color ~ '^#[0-9A-Fa-f]{6}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, profile_id)
);

CREATE TABLE app.school_timetables (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  weekday    smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  starts     time NOT NULL,
  ends       time NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends > starts),
  UNIQUE (profile_id, weekday, starts),
  FOREIGN KEY (subject_id, profile_id) REFERENCES app.school_subjects(id, profile_id) ON DELETE CASCADE
);

CREATE TABLE app.homework (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id   uuid NOT NULL,
  subject_id   uuid NOT NULL,
  description  text NOT NULL,
  due_date     date NOT NULL,
  priority     app.priority_level NOT NULL DEFAULT 'normal',
  completed_at timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz,
  FOREIGN KEY (subject_id, profile_id) REFERENCES app.school_subjects(id, profile_id) ON DELETE CASCADE
);

CREATE TABLE app.exams (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  exam_date  date NOT NULL,
  exam_time  time,
  material   text NOT NULL DEFAULT '',
  notes      text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  FOREIGN KEY (subject_id, profile_id) REFERENCES app.school_subjects(id, profile_id) ON DELETE CASCADE
);

CREATE TABLE app.school_bag_items (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES app.school_profiles(id) ON DELETE CASCADE,
  weekday    smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  item       text NOT NULL,
  packed_on  date,               -- آخر يوم وضع فيه الغرض بالحقيبة
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.school_routines (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id uuid NOT NULL REFERENCES app.school_profiles(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('sleep','wake','study','break','play','pack_bag')),
  weekday    smallint CHECK (weekday BETWEEN 1 AND 7),     -- فارغ = كل يوم
  starts     time NOT NULL,
  ends       time,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ========== العائلة والمشاركة ==========
CREATE TABLE app.family_groups (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.family_members (
  family_id  uuid NOT NULL REFERENCES app.family_groups(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  role       app.family_role NOT NULL DEFAULT 'member',
  status     app.member_status NOT NULL DEFAULT 'invited',
  joined_at  timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (family_id, user_id)
);

CREATE TABLE app.family_invitations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id   uuid NOT NULL REFERENCES app.family_groups(id) ON DELETE CASCADE,
  phone       text NOT NULL,
  role        app.family_role NOT NULL DEFAULT 'member',
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- لا مشاركة تلقائية: كل عنصر يشارك صراحة.
CREATE TABLE app.shares (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id     uuid NOT NULL REFERENCES app.family_groups(id) ON DELETE CASCADE,
  owner_id      uuid NOT NULL,
  shared_with   uuid REFERENCES app.users(id) ON DELETE CASCADE,  -- فارغ = كل العائلة
  reminder_id   uuid,
  event_id      uuid,
  task_id       uuid,
  medication_id uuid,
  health_consent_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(reminder_id, event_id, task_id, medication_id) = 1),
  -- الأدوية: موافقة صريحة ولشخص محدد.
  CHECK (medication_id IS NULL OR (health_consent_at IS NOT NULL AND shared_with IS NOT NULL)),
  FOREIGN KEY (reminder_id, owner_id)   REFERENCES app.reminders(id, user_id)   ON DELETE CASCADE,
  FOREIGN KEY (event_id, owner_id)      REFERENCES app.events(id, user_id)      ON DELETE CASCADE,
  FOREIGN KEY (task_id, owner_id)       REFERENCES app.tasks(id, user_id)       ON DELETE CASCADE,
  FOREIGN KEY (medication_id, owner_id) REFERENCES app.medications(id, user_id) ON DELETE CASCADE
);

-- ========== المساعد الذكي والإشعارات ==========
CREATE TABLE app.assistant_commands (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  source       text NOT NULL CHECK (source IN ('text','voice','suggestion')),
  input_text   text NOT NULL,
  parsed       jsonb,
  status       text NOT NULL DEFAULT 'needs_confirmation'
               CHECK (status IN ('needs_clarification','needs_confirmation','executed','rejected','failed')),
  provider     text,                        -- يسمح بتبديل مزود الذكاء الاصطناعي
  cost_micro_usd bigint CHECK (cost_micro_usd >= 0),
  confirmed_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'executed' OR confirmed_at IS NOT NULL)
);

CREATE TABLE app.notifications (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('reminder','family','school','system','subscription')),
  title         text NOT NULL,
  body          text NOT NULL DEFAULT '',
  data          jsonb NOT NULL DEFAULT '{}',
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  sent_at       timestamptz,
  read_at       timestamptz
);
CREATE INDEX ON app.notifications (scheduled_for) WHERE sent_at IS NULL;

-- ========== الاشتراكات ==========
CREATE TABLE app.plans (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code         text NOT NULL UNIQUE,
  kind         app.plan_kind NOT NULL,
  name_ar      text NOT NULL,
  period_months smallint CHECK (period_months IN (1,12)),
  price_minor  bigint NOT NULL DEFAULT 0 CHECK (price_minor >= 0),  -- تحدد بعد اختبار السوق
  currency     app.currency_code NOT NULL DEFAULT 'SYP',
  limits       jsonb NOT NULL DEFAULT '{}',
  active       boolean NOT NULL DEFAULT false
);

CREATE TABLE app.subscriptions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  plan_id    uuid NOT NULL REFERENCES app.plans(id),
  status     app.sub_status NOT NULL,
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE UNIQUE INDEX one_live_subscription ON app.subscriptions (user_id)
  WHERE status IN ('trial','active','past_due');

CREATE TABLE app.subscription_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid REFERENCES app.users(id) ON DELETE SET NULL,  -- يبقى السجل المالي
  subscription_id uuid REFERENCES app.subscriptions(id) ON DELETE SET NULL,
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),
  currency        app.currency_code NOT NULL,
  method          text NOT NULL,
  external_ref    text UNIQUE,
  paid_at         timestamptz NOT NULL DEFAULT now()
);

-- ========== الإدارة والدعم ==========
CREATE TABLE app.admin_users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role          text NOT NULL CHECK (role IN ('owner','support','finance')),
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.support_tickets (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('complaint','help','report','bug')),
  subject    text NOT NULL,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved','closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.support_messages (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id  uuid NOT NULL REFERENCES app.support_tickets(id) ON DELETE CASCADE,
  from_staff boolean NOT NULL DEFAULT false,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.reminder_templates (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title    text NOT NULL,
  category text NOT NULL,
  repeat   app.repeat_kind NOT NULL DEFAULT 'once',
  language text NOT NULL DEFAULT 'ar',
  active   boolean NOT NULL DEFAULT true
);

CREATE TABLE app.app_releases (
  platform     text NOT NULL CHECK (platform IN ('android','ios')),
  version      text NOT NULL,
  min_required boolean NOT NULL DEFAULT false,
  notes_ar     text NOT NULL DEFAULT '',
  released_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, version)
);

-- دون مفاتيح أجنبية حتى يبقى السجل بعد حذف الحسابات.
CREATE TABLE app.audit_logs (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id  uuid,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user','admin','system')),
  action    text NOT NULL,
  entity    text,
  entity_id uuid,
  meta      jsonb NOT NULL DEFAULT '{}',
  at        timestamptz NOT NULL DEFAULT now()
);

-- ========== الدوال ==========
-- يضبطها الـ API في كل معاملة:  SET LOCAL app.user_id = '<uuid>';
CREATE FUNCTION app.current_user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

-- صحيح لأي مستخدم دخول عضو في دور الـ API، وخاطئ للمالك ولدوال المالك.
CREATE FUNCTION app.is_api_caller() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT pg_has_role(current_user, 'zakkirni_api', 'member')
     AND NOT pg_has_role(current_user,
           (SELECT nspowner FROM pg_namespace WHERE nspname = 'app'), 'member')
$$;

CREATE FUNCTION app.touch() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

CREATE FUNCTION app.append_only() RETURNS trigger LANGUAGE plpgsql AS
$$ BEGIN RAISE EXCEPTION 'audit log is append only'; END $$;
CREATE TRIGGER audit_immutable BEFORE UPDATE OR DELETE ON app.audit_logs
  FOR EACH ROW EXECUTE FUNCTION app.append_only();

-- لا يتجاوز مجموع الدفعات قيمة الدين (مع قفل الصف ضد التزامن).
CREATE FUNCTION app.check_debt_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE total bigint; paid bigint;
BEGIN
  SELECT amount_minor INTO total FROM app.debts WHERE id = NEW.debt_id FOR UPDATE;
  SELECT coalesce(sum(amount_minor), 0) INTO paid FROM app.debt_payments
   WHERE debt_id = NEW.debt_id AND deleted_at IS NULL AND id <> NEW.id;
  IF NEW.deleted_at IS NULL AND paid + NEW.amount_minor > total THEN
    RAISE EXCEPTION 'payment exceeds remaining debt' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER debt_payment_limit BEFORE INSERT OR UPDATE ON app.debt_payments
  FOR EACH ROW EXECUTE FUNCTION app.check_debt_payment();

CREATE FUNCTION app.check_debt_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE paid bigint;
BEGIN
  SELECT coalesce(sum(amount_minor), 0) INTO paid FROM app.debt_payments
   WHERE debt_id = NEW.id AND deleted_at IS NULL;
  IF NEW.amount_minor < paid OR (paid > 0 AND NEW.currency <> OLD.currency) THEN
    RAISE EXCEPTION 'debt conflicts with recorded payments' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER debt_consistency BEFORE UPDATE OF amount_minor, currency ON app.debts
  FOR EACH ROW EXECUTE FUNCTION app.check_debt_change();

-- مخزون الدواء ينقص عند 'done' ويعود عند التراجع.
CREATE FUNCTION app.apply_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE delta int := 0; sched uuid;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.action = 'done' THEN delta := delta + 1; END IF;
  IF TG_OP <> 'DELETE' AND NEW.action = 'done' THEN delta := delta - 1; END IF;
  sched := CASE WHEN TG_OP = 'DELETE' THEN OLD.schedule_id ELSE NEW.schedule_id END;
  IF delta <> 0 THEN
    UPDATE app.medications m SET stock_units = m.stock_units + delta * m.units_per_dose
      FROM app.medication_schedules s
     WHERE s.id = sched AND m.id = s.medication_id AND m.stock_units IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER medication_stock AFTER INSERT OR UPDATE OR DELETE ON app.medication_logs
  FOR EACH ROW EXECUTE FUNCTION app.apply_stock();

-- دوال صلاحيات (SECURITY DEFINER لتجنب التكرار اللانهائي في السياسات).
CREATE FUNCTION app.is_member(f uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.family_members
                  WHERE family_id = f AND user_id = app.current_user_id() AND status = 'active')
$$;

CREATE FUNCTION app.is_manager(f uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.family_members
                  WHERE family_id = f AND user_id = app.current_user_id()
                    AND status = 'active' AND role = 'manager')
$$;

CREATE FUNCTION app.shared_with_me(kind text, item uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.shares s
      JOIN app.family_members me ON me.family_id = s.family_id
           AND me.user_id = app.current_user_id() AND me.status = 'active'
      JOIN app.family_members ow ON ow.family_id = s.family_id
           AND ow.user_id = s.owner_id AND ow.status = 'active'
     WHERE (s.shared_with IS NULL OR s.shared_with = me.user_id)
       AND item = CASE kind WHEN 'reminder' THEN s.reminder_id
                            WHEN 'event' THEN s.event_id
                            WHEN 'task' THEN s.task_id
                            WHEN 'medication' THEN s.medication_id END)
$$;

CREATE FUNCTION app.school_access(p uuid, manage boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = app, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM app.school_profiles
                  WHERE id = p AND (user_id = app.current_user_id()
                        OR (NOT manage AND student_user_id = app.current_user_id())))
$$;

-- منشئ العائلة يصبح مديرها.
CREATE FUNCTION app.add_family_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
BEGIN
  INSERT INTO app.family_members (family_id, user_id, role, status, joined_at)
  VALUES (NEW.id, NEW.owner_id, 'manager', 'active', now());
  RETURN NEW;
END $$;
CREATE TRIGGER family_owner AFTER INSERT ON app.family_groups
  FOR EACH ROW EXECUTE FUNCTION app.add_family_owner();

-- لا يضاف أحد دون قبوله، ولا يغير العضو دوره بنفسه.
CREATE FUNCTION app.guard_membership() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE me uuid := app.current_user_id();
BEGIN
  IF NOT app.is_api_caller() THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'invited' THEN
      RAISE EXCEPTION 'new members must be invited' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NEW.user_id <> OLD.user_id OR NEW.family_id <> OLD.family_id
     OR (NEW.status = 'active' AND OLD.status <> 'active'
         AND (NEW.user_id <> me OR OLD.status <> 'invited'))
     OR (NEW.role <> OLD.role AND NOT app.is_manager(OLD.family_id)) THEN
    RAISE EXCEPTION 'membership change not allowed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER membership_guard BEFORE INSERT OR UPDATE ON app.family_members
  FOR EACH ROW EXECUTE FUNCTION app.guard_membership();

-- الطالب يغير حالة الإنجاز فقط.
CREATE FUNCTION app.guard_student_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF app.is_api_caller() AND NOT app.school_access(OLD.profile_id, true)
     AND to_jsonb(NEW) - TG_ARGV[0] - 'updated_at'
         IS DISTINCT FROM to_jsonb(OLD) - TG_ARGV[0] - 'updated_at' THEN
    RAISE EXCEPTION 'students may only change %', TG_ARGV[0]
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER homework_student BEFORE UPDATE ON app.homework
  FOR EACH ROW EXECUTE FUNCTION app.guard_student_update('completed_at');
CREATE TRIGGER bag_student BEFORE UPDATE ON app.school_bag_items
  FOR EACH ROW EXECUTE FUNCTION app.guard_student_update('packed_on');

-- حذف الحساب وكل بياناته.
CREATE FUNCTION app.delete_my_account() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = app, pg_temp AS $$
DECLARE me uuid := app.current_user_id();
BEGIN
  IF me IS NULL THEN RAISE EXCEPTION 'no user'; END IF;
  INSERT INTO app.audit_logs (actor_id, actor_kind, action, entity, entity_id)
  VALUES (me, 'user', 'account.delete', 'users', me);
  DELETE FROM app.users WHERE id = me;
END $$;

REVOKE EXECUTE ON FUNCTION app.delete_my_account() FROM PUBLIC;

-- updated_at وفهارس المزامنة لكل جدول فيه العمود.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT table_name FROM information_schema.columns
            WHERE table_schema = 'app' AND column_name = 'updated_at' LOOP
    EXECUTE format('CREATE TRIGGER touch BEFORE UPDATE ON app.%I FOR EACH ROW EXECUTE FUNCTION app.touch()', t);
  END LOOP;
  FOR t IN SELECT c1.table_name FROM information_schema.columns c1
             JOIN information_schema.columns c2 USING (table_schema, table_name)
            WHERE c1.table_schema = 'app' AND c1.column_name = 'user_id' AND c2.column_name = 'updated_at' LOOP
    EXECUTE format('CREATE INDEX ON app.%I (user_id, updated_at)', t);
  END LOOP;
END $$;
CREATE INDEX ON app.debt_payments (debt_id);
CREATE INDEX ON app.family_members (user_id);
CREATE INDEX ON app.shares (family_id);
CREATE INDEX ON app.school_profiles (student_user_id);

-- ========== الأدوار والصلاحيات ==========
-- zakkirni_api   : الخادم الذي يخدم التطبيق، محكوم بسياسات الصفوف.
-- zakkirni_auth  : خدمة الدخول فقط.
-- zakkirni_admin : لوحة الإدارة، لا ترى الأدوية ولا الديون ولا الملاحظات.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zakkirni_api')   THEN CREATE ROLE zakkirni_api NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zakkirni_auth')  THEN CREATE ROLE zakkirni_auth NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zakkirni_admin') THEN CREATE ROLE zakkirni_admin NOLOGIN; END IF;
END $$;
GRANT USAGE ON SCHEMA app TO zakkirni_api, zakkirni_auth, zakkirni_admin;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  app.user_settings, app.devices, app.files, app.reminders, app.events, app.tasks, app.task_steps,
  app.occasions, app.debts, app.debt_payments, app.bills, app.bill_payments, app.medications,
  app.medication_schedules, app.medication_logs, app.reminder_logs, app.school_profiles,
  app.school_subjects, app.school_timetables, app.homework, app.exams, app.school_bag_items,
  app.school_routines, app.family_groups, app.family_members, app.family_invitations, app.shares,
  app.assistant_commands
  TO zakkirni_api;
GRANT SELECT ON app.users, app.plans, app.subscriptions, app.subscription_payments,
  app.reminder_templates, app.app_releases TO zakkirni_api;
GRANT UPDATE (display_name, birth_year, language, country, timezone, avatar_file_id, last_active_at)
  ON app.users TO zakkirni_api;
GRANT SELECT, UPDATE (read_at) ON app.notifications TO zakkirni_api;
GRANT SELECT, INSERT ON app.support_tickets, app.support_messages TO zakkirni_api;

GRANT SELECT, INSERT, UPDATE ON app.users, app.auth_identities, app.otp_codes, app.sessions TO zakkirni_auth;

GRANT SELECT (id, display_name, phone, country, language, created_at, last_active_at, deletion_requested_at)
  ON app.users TO zakkirni_admin;
GRANT SELECT, INSERT, UPDATE ON app.plans, app.subscriptions, app.subscription_payments,
  app.support_tickets, app.support_messages, app.reminder_templates, app.app_releases TO zakkirni_admin;
GRANT SELECT, INSERT ON app.audit_logs TO zakkirni_admin;

GRANT EXECUTE ON FUNCTION app.delete_my_account() TO zakkirni_api;

-- في الإنتاج: أنشئ مستخدم دخول للخادم ثم امنحه الدور:
--   CREATE ROLE api_login LOGIN PASSWORD '...';  GRANT zakkirni_api TO api_login;

-- ========== سياسات الصفوف ==========
-- جداول يملكها صاحبها فقط.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_settings','devices','files','occasions','debts','debt_payments',
      'bills','bill_payments','assistant_commands'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON app.%I TO zakkirni_api
      USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id())', t);
  END LOOP;
  -- جداول تكتب من صاحبها، وتقرأ أيضاً ممن شوركت معه.
  FOR t IN SELECT unnest(ARRAY['reminders','events','tasks','medications']) LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON app.%I TO zakkirni_api
      USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id())', t);
    EXECUTE format('CREATE POLICY shared_read ON app.%I FOR SELECT TO zakkirni_api
      USING (app.shared_with_me(%L, id))', t, rtrim(t, 's'));
  END LOOP;
  FOREACH t IN ARRAY ARRAY['task_steps','reminder_logs','medication_schedules','medication_logs'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON app.%I TO zakkirni_api
      USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id())', t);
  END LOOP;
  -- المدرسة: ولي الأمر يدير، والطالب يقرأ.
  FOREACH t IN ARRAY ARRAY['school_subjects','school_timetables','homework','exams',
      'school_bag_items','school_routines'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY guardian ON app.%I TO zakkirni_api
      USING (app.school_access(profile_id, true)) WITH CHECK (app.school_access(profile_id, true))', t);
    EXECUTE format('CREATE POLICY student_read ON app.%I FOR SELECT TO zakkirni_api
      USING (app.school_access(profile_id, false))', t);
  END LOOP;
END $$;

-- المشاركة: يقرأ المتلقي جرعات وسجل الدواء المشارك معه.
CREATE POLICY shared_read ON app.task_steps FOR SELECT TO zakkirni_api
  USING (app.shared_with_me('task', task_id));
CREATE POLICY shared_read ON app.medication_schedules FOR SELECT TO zakkirni_api
  USING (app.shared_with_me('medication', medication_id));
CREATE POLICY shared_read ON app.medication_logs FOR SELECT TO zakkirni_api
  USING (EXISTS (SELECT 1 FROM app.medication_schedules s WHERE s.id = schedule_id));

CREATE POLICY student_update ON app.homework FOR UPDATE TO zakkirni_api
  USING (app.school_access(profile_id, false));
CREATE POLICY student_update ON app.school_bag_items FOR UPDATE TO zakkirni_api
  USING (app.school_access(profile_id, false));

ALTER TABLE app.school_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY guardian ON app.school_profiles TO zakkirni_api
  USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id());
CREATE POLICY student_read ON app.school_profiles FOR SELECT TO zakkirni_api
  USING (student_user_id = app.current_user_id());

ALTER TABLE app.users ENABLE ROW LEVEL SECURITY;
CREATE POLICY self ON app.users TO zakkirni_api
  USING (id = app.current_user_id() OR guardian_id = app.current_user_id())
  WITH CHECK (id = app.current_user_id() OR guardian_id = app.current_user_id());
CREATE POLICY auth_all ON app.users TO zakkirni_auth USING (true) WITH CHECK (true);
CREATE POLICY admin_read ON app.users FOR SELECT TO zakkirni_admin USING (true);

ALTER TABLE app.family_groups ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON app.family_groups FOR SELECT TO zakkirni_api
  USING (owner_id = app.current_user_id() OR app.is_member(id));
CREATE POLICY create_own ON app.family_groups FOR INSERT TO zakkirni_api
  WITH CHECK (owner_id = app.current_user_id());
CREATE POLICY change ON app.family_groups FOR UPDATE TO zakkirni_api
  USING (owner_id = app.current_user_id()) WITH CHECK (owner_id = app.current_user_id());
CREATE POLICY remove ON app.family_groups FOR DELETE TO zakkirni_api
  USING (owner_id = app.current_user_id());

ALTER TABLE app.family_members ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON app.family_members FOR SELECT TO zakkirni_api
  USING (user_id = app.current_user_id() OR app.is_member(family_id));
CREATE POLICY invite ON app.family_members FOR INSERT TO zakkirni_api
  WITH CHECK (app.is_manager(family_id));
CREATE POLICY change ON app.family_members FOR UPDATE TO zakkirni_api
  USING (user_id = app.current_user_id() OR app.is_manager(family_id));
CREATE POLICY leave ON app.family_members FOR DELETE TO zakkirni_api
  USING (user_id = app.current_user_id() OR app.is_manager(family_id));

ALTER TABLE app.family_invitations ENABLE ROW LEVEL SECURITY;
CREATE POLICY manager ON app.family_invitations TO zakkirni_api
  USING (app.is_manager(family_id)) WITH CHECK (app.is_manager(family_id));

ALTER TABLE app.shares ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON app.shares FOR SELECT TO zakkirni_api
  USING (owner_id = app.current_user_id()
         OR (app.is_member(family_id) AND (shared_with IS NULL OR shared_with = app.current_user_id())));
CREATE POLICY give ON app.shares FOR INSERT TO zakkirni_api
  WITH CHECK (owner_id = app.current_user_id() AND app.is_member(family_id));
CREATE POLICY revoke_share ON app.shares FOR DELETE TO zakkirni_api
  USING (owner_id = app.current_user_id());

ALTER TABLE app.notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner ON app.notifications TO zakkirni_api
  USING (user_id = app.current_user_id());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['subscriptions','subscription_payments','support_tickets'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON app.%I TO zakkirni_api
      USING (user_id = app.current_user_id()) WITH CHECK (user_id = app.current_user_id())', t);
    EXECUTE format('CREATE POLICY admin_all ON app.%I TO zakkirni_admin USING (true) WITH CHECK (true)', t);
  END LOOP;
END $$;

ALTER TABLE app.support_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_read ON app.support_messages FOR SELECT TO zakkirni_api
  USING (EXISTS (SELECT 1 FROM app.support_tickets t WHERE t.id = ticket_id));
CREATE POLICY owner_write ON app.support_messages FOR INSERT TO zakkirni_api
  WITH CHECK (NOT from_staff AND EXISTS (SELECT 1 FROM app.support_tickets t WHERE t.id = ticket_id));
CREATE POLICY admin_all ON app.support_messages TO zakkirni_admin USING (true) WITH CHECK (true);

-- إحصاءات مجمعة فقط للوحة الإدارة، دون أي محتوى شخصي.
CREATE VIEW app.admin_stats AS
SELECT (SELECT count(*) FROM app.users)                                             AS users_total,
       (SELECT count(*) FROM app.users WHERE created_at > now() - interval '7 days') AS users_new_7d,
       (SELECT count(*) FROM app.users WHERE last_active_at > now() - interval '30 days') AS users_active_30d,
       (SELECT count(*) FROM app.reminders)                                         AS reminders_total,
       (SELECT round(100.0 * count(*) FILTER (WHERE action = 'done') / nullif(count(*), 0), 1)
          FROM app.reminder_logs)                                                   AS reminders_done_pct,
       (SELECT count(*) FROM app.subscriptions WHERE status = 'active')             AS paid_active;
GRANT SELECT ON app.admin_stats TO zakkirni_admin;

INSERT INTO app.plans (code, kind, name_ar, active) VALUES ('free', 'free', 'المجانية', true);
INSERT INTO app.plans (code, kind, name_ar, period_months) VALUES
  ('individual_m', 'individual', 'الفردية - شهرية', 1),
  ('family_m', 'family', 'العائلية - شهرية', 1),
  ('school_m', 'school', 'المدرسية - شهرية', 1);

COMMIT;
