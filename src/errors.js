export function httpError(status, code) {
  const e = new Error(code);
  e.statusCode = status;
  e.code = code;
  return e;
}

const PG = {
  '42501': [403, 'forbidden'],
  '23505': [409, 'conflict'],
  '23503': [422, 'invalid_reference'],
  '23514': [422, 'invalid_value'],
  '23502': [422, 'missing_value'],
  '22P02': [422, 'invalid_value'],
  '22007': [422, 'invalid_value'],
  '22008': [422, 'invalid_value'],
  '22003': [422, 'invalid_value'],
  '22001': [422, 'invalid_value'],
  '22023': [422, 'invalid_value'],
  P0001: [400, 'rejected'],
};

export function errorHandler(err, req, reply) {
  const mapped = typeof err.code === 'string' ? PG[err.code] : undefined;
  if (mapped) {
    return reply.code(mapped[0]).send({ error: mapped[1], constraint: err.constraint });
  }
  if (err.statusCode && err.statusCode < 500) {
    return reply.code(err.statusCode).send({ error: err.code ?? 'bad_request', message: err.message });
  }
  // أخطاء خارجية متوقعة نعيد رمزها؛ غيرها تبقى 500 دون تفاصيل.
  if (err.statusCode === 502 || err.statusCode === 503) {
    return reply.code(err.statusCode).send({ error: err.code });
  }
  req.log.error(err);
  return reply.code(500).send({ error: 'internal' });
}
