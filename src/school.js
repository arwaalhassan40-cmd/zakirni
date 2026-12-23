/** تعريف مجموعات «مدرستي»: ما يحق للتطبيق كتابته في كل جدول، وتحقق الشكل. */
const uuid = { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' };
const time = { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' };
const date = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };
const weekday = { type: 'integer', minimum: 1, maximum: 7 };
const text = (max) => ({ type: 'string', maxLength: max });

export const COLLECTIONS = {
  subjects: {
    table: 'school_subjects',
    props: {
      name: { type: 'string', minLength: 1, maxLength: 80 },
      teacher: { type: ['string', 'null'], maxLength: 80 },
      color: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
    },
    required: ['name'],
    order: 'name',
  },
  timetable: {
    table: 'school_timetables',
    props: { subject_id: uuid, weekday, starts: time, ends: time },
    required: ['subject_id', 'weekday', 'starts', 'ends'],
    order: 'weekday, starts',
  },
  homework: {
    table: 'homework',
    props: {
      subject_id: uuid,
      description: { type: 'string', minLength: 1, maxLength: 500 },
      due_date: date,
      priority: { type: 'string', enum: ['normal', 'important'] },
    },
    required: ['subject_id', 'description', 'due_date'],
    order: 'due_date, id',
    soft: true,
  },
  exams: {
    table: 'exams',
    props: {
      subject_id: uuid,
      exam_date: date,
      exam_time: { anyOf: [time, { type: 'null' }] },
      material: text(500),
      notes: text(500),
    },
    required: ['subject_id', 'exam_date'],
    order: 'exam_date',
    soft: true,
  },
  bag: {
    table: 'school_bag_items',
    props: { weekday, item: { type: 'string', minLength: 1, maxLength: 80 } },
    required: ['weekday', 'item'],
    order: 'weekday, item',
  },
  routines: {
    table: 'school_routines',
    props: {
      kind: { type: 'string', enum: ['sleep', 'wake', 'study', 'break', 'play', 'pack_bag'] },
      weekday: { anyOf: [weekday, { type: 'null' }] },
      starts: time,
      ends: { anyOf: [time, { type: 'null' }] },
    },
    required: ['kind', 'starts'],
    order: 'starts',
  },
};

export const PROFILE_PROPS = {
  student_name: { type: 'string', minLength: 1, maxLength: 100 },
  grade: { type: 'string', minLength: 1, maxLength: 40 },
  school_name: { type: ['string', 'null'], maxLength: 120 },
  school_days: { type: 'array', maxItems: 7, uniqueItems: true, items: weekday },
  leave_time: { anyOf: [time, { type: 'null' }] },
  return_time: { anyOf: [time, { type: 'null' }] },
  guardian_name: { type: ['string', 'null'], maxLength: 100 },
  notify_guardian: { type: 'boolean' },
};

export const COLLECTION_NAMES = Object.keys(COLLECTIONS);
