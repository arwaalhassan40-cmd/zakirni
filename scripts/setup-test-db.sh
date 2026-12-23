#!/bin/sh
# ينشئ قاعدة اختبار محلية (zk_api_test) بالمخطط والأدوار. يحتاج مستخدم postgres.
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
psql -q -c "DROP DATABASE IF EXISTS zk_api_test"
psql -q -c "CREATE DATABASE zk_api_test ENCODING 'UTF8' TEMPLATE template0 LOCALE 'C.UTF-8'"
psql -q -v ON_ERROR_STOP=1 -d zk_api_test -f "$DIR/schema.sql"
for f in "$DIR"/migrations/*.sql; do psql -q -v ON_ERROR_STOP=1 -d zk_api_test -f "$f"; done
psql -q -c "DROP ROLE IF EXISTS api_login" -c "DROP ROLE IF EXISTS auth_login" -c "DROP ROLE IF EXISTS push_login" -c "DROP ROLE IF EXISTS admin_login"
psql -q -v ON_ERROR_STOP=1 -d zk_api_test -f "$DIR/dev-roles.sql"
