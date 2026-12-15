/**
 * الجداول القابلة للمزامنة والأعمدة التي يحق للتطبيق كتابتها.
 * id يولده الهاتف (UUID). user_id يفرضه الخادم دائماً.
 */
export const SYNC = {
  reminders: {
    cols: ['title', 'description', 'category', 'start_local', 'timezone', 'repeat', 'interval_n',
      'weekdays', 'until_local', 'priority', 'sound', 'pre_alert_minutes', 'deleted_at'],
  },
  events: {
    cols: ['title', 'kind', 'location', 'notes', 'reminder_id', 'ends_local', 'deleted_at'],
  },
  tasks: {
    cols: ['title', 'category', 'priority', 'due_local', 'reminder_id', 'completed_at', 'deleted_at'],
  },
  occasions: {
    cols: ['title', 'person', 'kind', 'date', 'repeats_yearly', 'remind_days_before',
      'photo_file_id', 'notes', 'deleted_at'],
  },
  debts: {
    cols: ['person', 'owed_to_me', 'amount_minor', 'currency', 'debt_date', 'due_date',
      'phone', 'notes', 'deleted_at'],
  },
  debt_payments: {
    cols: ['debt_id', 'amount_minor', 'paid_on', 'receipt_file_id', 'notes', 'deleted_at'],
  },
  bills: {
    cols: ['name', 'kind', 'amount_minor', 'currency', 'first_due', 'every_months',
      'end_date', 'remind_days_before', 'deleted_at'],
  },
  medications: {
    // الكمية يغيرها الخادم من سجل الجرعات، فتكتب عند الإنشاء فقط.
    // لتغييرها لاحقاً: PUT /medications/:id/stock
    cols: ['name', 'dose_text', 'units_per_dose', 'stock_units', 'start_date', 'end_date',
      'every_days', 'photo_file_id', 'notes', 'deleted_at'],
    insertOnly: ['stock_units'],
  },
  medication_schedules: {
    // استخدم UUID ثابتاً مشتقاً من (الدواء + الوقت) حتى تعيد إضافة نفس الوقت الصف المحذوف.
    cols: ['medication_id', 'time_of_day', 'deleted_at'],
  },
};

/** سجلات تكتب بمفتاحها الطبيعي، والتراجع عنها حذف فعلي. */
export const LOGS = {
  reminders: {
    table: 'reminder_logs',
    cols: ['reminder_id', 'occurrence_local', 'action', 'snoozed_until'],
    key: ['reminder_id', 'occurrence_local'],
    resetNull: ['snoozed_until'],
    extraSet: 'acted_at = now()',
  },
  medications: {
    table: 'medication_logs',
    cols: ['schedule_id', 'occurrence_local', 'action', 'snoozed_until'],
    key: ['schedule_id', 'occurrence_local'],
    resetNull: ['snoozed_until'],
    extraSet: 'acted_at = now()',
  },
  'bill-payments': {
    table: 'bill_payments',
    cols: ['bill_id', 'due_date', 'amount_minor', 'paid_at'],
    key: ['bill_id', 'due_date'],
    resetNull: ['amount_minor'],
  },
};

export const PULLABLE = new Set([
  ...Object.keys(SYNC),
  'reminder_logs',
  'medication_logs',
  'bill_payments',
]);
